import { Fragment, useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import {
  Newspaper,
  Plus,
  Trash2,
  Play,
  RefreshCw,
  Filter,
  Bell,
  TrendingUp,
  Flame,
  Briefcase,
  Clock,
  ExternalLink,
  Zap,
  Search,
  Globe,
  Paperclip,
  FolderPlus,
  Eye,
  Edit3,
  X,
  Check,
  AlertTriangle,
  ShieldAlert,
  RotateCcw,
  Building2,
  MapPin,
  Phone,
  User,
  FileText,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  Sparkles,
  Download,
  ArrowRight,
  ClipboardPaste,
  Compass,
  Send,
  Info,
} from 'lucide-react';
import {
  newsApi,
  tasksApi,
  getApiErrorMessage,
  showDesktopNotification,
  type BackgroundTaskResponse,
  type TenderCatalogResponse,
  type TenderNoticeItem,
  type TenderRegionSpec,
  type TenderSourceSpec,
  type DirectCrawlResponse,
  type DirectCrawlSiteNotice,
  type CrawlStreamEvent,
  type NoticeAIPickResponse,
  type NewsSchedulerStatus,
  type MonitorTaskItem,
  type UpdateNoticeRequest,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useResponsive } from '../hooks/useResponsive';
import { hasPermission } from '../utils/permissions';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip, { InfoTip } from '../components/common/Tooltip';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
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
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Alert, AlertAction, AlertClose, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import KpiCard from '@/components/common/KpiCard';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Progress } from '@/components/ui/progress';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import SectionHeader from '@/components/common/SectionHeader';
import PaginationBar from '@/components/common/PaginationBar';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import type { Tone } from '@/lib/tone';

type NewsTab = 'notices' | 'crawler' | 'today-hot' | 'tasks';
type HotCategory = 'all' | 'hot' | 'business';
type BudgetRangeKey = '' | '0-100' | '100-500' | '500-2000' | '2000+';
type NoticeSortKey = 'pub_date' | 'relevance' | 'budget_desc';
type ToastTone = 'success' | 'info' | 'warning';

interface HotItem extends Partial<TenderNoticeItem> {
  id: string;
  title: string;
  url: string;
  source: string;
  pub_date: string;
  content?: string;
  brief_text?: string;
  keyword_score: number;
  relevance_score: number;
  category: string;
  is_hot: boolean;
  hot_score: number;
  created_at?: string | null;
}

interface CrawlReportState {
  targetLabel: string;
  usedKeywords: string;
  usedRegion?: string;
  data: DirectCrawlResponse;
}

interface CrawlProgressItem {
  source_id: string;
  site: string;
  status: 'running' | 'ok' | 'blocked' | 'manual' | 'error';
  crawled_count?: number;
  duplicates?: number;
  message?: string;
}

interface CrawlProgressState {
  targetLabel: string;
  totalSources: number;
  completedSources: number;
  items: CrawlProgressItem[];
}

interface AiPickProgressState {
  taskId: string;
  progress: number;
  message: string;
  elapsedSeconds: number;
}

interface ConvertProgressState {
  taskId: string;
  noticeId: string;
  title: string;
  progress: number;
  message: string;
  elapsedSeconds: number;
}

interface MonitorTaskProgressState {
  taskId: string;
  monitorTaskId: string;
  taskType: 'news_task_run' | 'news_semantic_filter';
  taskName: string;
  progress: number;
  message: string;
  elapsedSeconds: number;
  threshold?: number;
}

interface HotRefreshProgressState {
  taskId: string;
  progress: number;
  message: string;
  elapsedSeconds: number;
}

interface CompletedConvertProjectState {
  projectId: string;
  name: string;
  warnings?: string[];
  alreadyExists?: boolean;
}

type ExtendedNoticeAIPickRequest = Parameters<typeof newsApi.aiPickNotices>[0] & {
  has_annex?: boolean;
  budget_min?: number;
  budget_max?: number;
  task_id?: string;
};

type ExtendedNoticeAIPickResponse = NoticeAIPickResponse & {
  warnings?: string[];
  failed_batches?: number;
};

const NEWS_SNAPSHOT_KEY = 'news:workspace';
const NEWS_TOAST_ID = 'news-toast';
const NEWS_ERROR_TOAST_ID = 'news-error';

// 实时查找进度里各站点状态胶囊的色调
const CRAWL_ITEM_STATUS_TONE: Record<CrawlProgressItem['status'], Tone> = {
  running: 'primary',
  ok: 'success',
  blocked: 'warning',
  error: 'danger',
  manual: 'neutral',
};

// 列表里可点开详情的公告标题（link 外观）：长标题可换行，手机端补足点击高度
const NOTICE_TITLE_BUTTON_CLASS =
  'h-auto max-w-full justify-start whitespace-normal text-left text-base leading-normal font-semibold text-foreground max-md:min-h-9 pointer-coarse:min-h-9';

interface NewsWorkspaceSnapshot {
  activeTab?: NewsTab;
  crawlTaskId?: string | null;
  crawlingTarget?: string;
  crawlTargetLabel?: string;
  crawlUsedKeywords?: string;
  crawlUsedRegion?: string;
  crawlProgress?: CrawlProgressState | null;
  crawlReport?: CrawlReportState | null;
  showAiPickPanel?: boolean;
  aiPickLoading?: boolean;
  aiPickTaskId?: string | null;
  aiPickProgress?: AiPickProgressState | null;
  aiPickResult?: ExtendedNoticeAIPickResponse | null;
  hotRefreshing?: boolean;
  hotRefreshTaskId?: string | null;
  hotRefreshProgress?: HotRefreshProgressState | null;
  runningTaskId?: string;
  taskActionLabel?: string;
  monitorTaskProgressMap?: Record<string, MonitorTaskProgressState>;
  taskPreviewTitle?: string;
  taskPreviewTaskId?: string;
  taskPreviewItems?: TenderNoticeItem[];
  convertingNoticeId?: string | null;
  convertTaskId?: string | null;
  convertProgress?: ConvertProgressState | null;
  completedConvertProject?: CompletedConvertProjectState | null;
}

function buildCrawlProgressFromTask(
  task: BackgroundTaskResponse,
  fallbackLabel: string,
): CrawlProgressState {
  const meta = (task.meta || {}) as Record<string, unknown>;
  const totalSources = Math.max(1, Number(meta.total_sources || 1));
  const completedSources = Math.max(0, Number(meta.completed_sources || 0));
  const rawStatuses = Array.isArray(meta.source_statuses) ? meta.source_statuses : [];
  const items: CrawlProgressItem[] = rawStatuses.map((raw, idx) => {
    const st = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const statusRaw = String(st.status || 'ok');
    const normalizedStatus: CrawlProgressItem['status'] =
      statusRaw === 'blocked'
        ? 'blocked'
        : statusRaw === 'manual'
          ? 'manual'
          : statusRaw === 'error'
            ? 'error'
            : statusRaw === 'running'
              ? 'running'
              : 'ok';
    return {
      source_id: String(st.source_id || `src_${idx}`),
      site: String(st.site || st.source_id || '招采站点'),
      status: normalizedStatus,
      crawled_count: typeof st.crawled_count === 'number' ? st.crawled_count : undefined,
      duplicates: typeof st.duplicates === 'number' ? st.duplicates : undefined,
      message: typeof st.message === 'string' ? st.message : undefined,
    };
  });
  const currentSite = typeof meta.current_site === 'string' ? meta.current_site.trim() : '';
  if (
    currentSite &&
    (task.status === 'pending' || task.status === 'running') &&
    !items.some((it) => it.site === currentSite)
  ) {
    items.push({
      source_id: `running:${currentSite}`,
      site: currentSite,
      status: 'running',
    });
  }
  return {
    targetLabel: fallbackLabel || '全网招采平台查找',
    totalSources,
    completedSources,
    items,
  };
}

const COMPANY_PROFILE_STORAGE_KEY = 'bidmaster_news_company_profile';

const FALLBACK_SPANS = [
  { code: '1d', label: '最近 1 天', hours: 24 },
  { code: '3d', label: '最近 3 天', hours: 72 },
  { code: '7d', label: '最近 7 天', hours: 168 },
  { code: '14d', label: '最近 14 天', hours: 336 },
];

const PACE_OPTIONS = [
  { value: 'fast', label: '快速（推荐）' },
  { value: 'normal', label: '均衡' },
  { value: 'calm', label: '稳健防限流' },
];

const DEPTH_OPTIONS = [
  { value: 1, label: '快速（浅层 · 1 页）' },
  { value: 2, label: '标准（推荐 · 2 页）' },
  { value: 3, label: '较深（3 页）' },
  { value: 4, label: '深度（4 页）' },
  { value: 5, label: '全面（5 页）' },
];

const BASE_INTERVAL_OPTIONS = [
  { value: 15, label: '每 15 分钟' },
  { value: 30, label: '每 30 分钟' },
  { value: 60, label: '每 1 小时（推荐）' },
  { value: 120, label: '每 2 小时' },
  { value: 240, label: '每 4 小时' },
  { value: 720, label: '每 12 小时' },
  { value: 1440, label: '每天 1 次' },
];

/** 监控间隔（分钟）换算成能整除的最大单位：每 N 周 / 天 / 小时 / 分钟 */
function formatIntervalMinutes(minutes: number): string {
  if (minutes % 10080 === 0) return `每 ${minutes / 10080} 周`;
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`;
  return `每 ${minutes} 分钟`;
}

function buildIntervalOptions(currentMinutes: number): Array<{ value: number; label: string }> {
  const safeVal = Math.max(5, Math.round(currentMinutes || 60));
  if (BASE_INTERVAL_OPTIONS.some((opt) => opt.value === safeVal)) {
    return BASE_INTERVAL_OPTIONS;
  }
  return [...BASE_INTERVAL_OPTIONS, { value: safeVal, label: formatIntervalMinutes(safeVal) }].sort(
    (a, b) => a.value - b.value,
  );
}

function formatLookbackShort(hours?: number): string {
  const h = Math.max(1, Math.round(hours || 72));
  if (h % 24 === 0) {
    return `近 ${h / 24} 天`;
  }
  return `近 ${h} 小时`;
}

function getDepthShortLabel(maxPages?: number): string {
  const p = Math.max(1, Math.round(maxPages || 2));
  if (p <= 1) return '快速深度';
  if (p === 2) return '标准深度';
  if (p === 3) return '较深查找';
  return '深度查找';
}

function formatIntervalShort(minutes?: number): string {
  const m = Math.max(5, Math.round(minutes || 60));
  if (m === 1440) return '每天 1 次';
  return formatIntervalMinutes(m);
}

function extractPrimarySearchKeyword(rawKeywords?: string): string {
  const tokens = (rawKeywords || '')
    .split(/[,，、;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return tokens[0] || '';
}

function isLlmConfigErrorText(msg: string): boolean {
  return /(模型|API\s*Key|api_key|LLM|未配置|密钥|供应商|model)/i.test(msg);
}

function formatFriendlySiteNoticeReason(
  kind: 'blocked' | 'manual' | 'error',
  raw?: string,
): string {
  const text = (raw || '').trim();
  if (kind === 'manual') {
    return '该官网需在网页端浏览检索，可直达官网查看';
  }
  if (kind === 'blocked') {
    if (text && !/(Exception|Error|Traceback|HTTP\s*\d|status\s*code|playwright|httpx)/i.test(text) && text.length <= 60) {
      return text;
    }
    return '该官网开启了访问验证，请前往官网查看最新公告';
  }
  if (!text) return '官网暂不可达，请稍后重试或直接打开官网';
  if (/(timeout|timed out|超时)/i.test(text)) {
    return '官网响应超时，请稍后重试或直接打开官网';
  }
  if (/(ssl|certificate|connect|dns|name or service|network|reset by peer|refused)/i.test(text)) {
    return '官网网络连接异常，请稍后重试或直接打开官网';
  }
  if (/(403|401|429|500|502|503|504|Exception|Error|Traceback|httpx|playwright)/i.test(text)) {
    return '官网暂时无法自动读取，建议稍后重试或前往官网查看';
  }
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}

// 关注等级只按综合分（关键词命中 + AI 匹配）分档，不再使用「热点 / 商机」字样，避免与分类徽标混淆
function getHotLevelMeta(score: number): { label: string; tone: Tone } {
  if (score >= 0.8) {
    return { label: '优先关注', tone: 'danger' };
  }
  if (score >= 0.6) {
    return { label: '重点关注', tone: 'warning' };
  }
  if (score >= 0.4) {
    return { label: '推荐关注', tone: 'primary' };
  }
  return { label: '常规动态', tone: 'neutral' };
}

async function extractBlobApiErrorMessage(e: unknown, fallback: string): Promise<string> {
  const resp = (e as { response?: { data?: unknown; status?: number } })?.response;
  const data = resp?.data;
  if (data instanceof Blob) {
    try {
      const text = (await data.text()).trim();
      if (text) {
        try {
          const parsed = JSON.parse(text) as { detail?: unknown; message?: unknown };
          if (typeof parsed?.detail === 'string' && parsed.detail.trim()) {
            return parsed.detail.trim();
          }
          if (parsed?.detail !== undefined && parsed?.detail !== null) {
            return JSON.stringify(parsed.detail);
          }
          if (typeof parsed?.message === 'string' && parsed.message.trim()) {
            return parsed.message.trim();
          }
        } catch {
          if (!/^<!doctype|^<html/i.test(text) && text.length <= 240) {
            return text;
          }
        }
      }
    } catch {
      // 忽略 Blob 读取异常，回退通用错误解析
    }
  }
  return getApiErrorMessage(e, fallback);
}

const MAX_POLL_CONSECUTIVE_ERRORS = 5;

async function runSafeTaskPoll(options: {
  taskId: string;
  intervalMs: number;
  errorRetryMs?: number;
  maxConsecutiveErrors?: number;
  isActive: () => boolean;
  onProgress: (task: BackgroundTaskResponse) => void;
  onTerminal: (task: BackgroundTaskResponse) => Promise<void> | void;
  onFatalError: (
    reason: 'auth' | 'not_found' | 'max_retries',
    message: string,
    status?: number,
  ) => void;
}): Promise<void> {
  const {
    taskId,
    intervalMs,
    errorRetryMs = 1500,
    maxConsecutiveErrors = MAX_POLL_CONSECUTIVE_ERRORS,
    isActive,
    onProgress,
    onTerminal,
    onFatalError,
  } = options;

  let consecutiveErrors = 0;

  while (isActive()) {
    try {
      const res = await tasksApi.get(taskId);
      if (!isActive()) return;
      consecutiveErrors = 0;
      const task = res.data;

      if (task.status === 'pending' || task.status === 'running') {
        onProgress(task);
        await new Promise((r) => window.setTimeout(r, intervalMs));
        continue;
      }

      await onTerminal(task);
      return;
    } catch (e) {
      if (!isActive()) return;
      const status = (e as { response?: { status?: number } })?.response?.status;
      if (status === 404) {
        onFatalError('not_found', '后台任务已结束或不存在', status);
        return;
      }
      if (status === 401 || status === 403) {
        onFatalError(
          'auth',
          getApiErrorMessage(
            e,
            status === 401 ? '登录状态已过期，请重新登录' : '无权查看该后台任务进度',
          ),
          status,
        );
        return;
      }
      consecutiveErrors += 1;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        onFatalError(
          'max_retries',
          `查询任务进度连续失败 ${maxConsecutiveErrors} 次（${getApiErrorMessage(e, '网络或服务异常')}），已自动停止等待，请稍后刷新查看`,
          status,
        );
        return;
      }
      await new Promise((r) => window.setTimeout(r, errorRetryMs));
    }
  }
}

const BASE_THRESHOLD_OPTIONS = [
  { value: 0.5, label: '50%（宽泛）' },
  { value: 0.6, label: '60%（均衡）' },
  { value: 0.65, label: '65%（推荐）' },
  { value: 0.7, label: '70%（精准）' },
  { value: 0.8, label: '80%（严格）' },
];

function buildThresholdOptions(currentVal: number): Array<{ value: number; label: string }> {
  const normalized = Math.round(currentVal * 100) / 100;
  if (BASE_THRESHOLD_OPTIONS.some((opt) => Math.abs(opt.value - normalized) < 0.001)) {
    return BASE_THRESHOLD_OPTIONS;
  }
  return [
    ...BASE_THRESHOLD_OPTIONS,
    { value: normalized, label: `${Math.round(normalized * 100)}%（默认设置）` },
  ].sort((a, b) => a.value - b.value);
}

const BUDGET_RANGE_OPTIONS: Array<{ value: BudgetRangeKey; label: string }> = [
  { value: '', label: '不限预算' },
  { value: '0-100', label: '100万以内' },
  { value: '100-500', label: '100~500万' },
  { value: '500-2000', label: '500~2000万' },
  { value: '2000+', label: '2000万以上' },
];

const SORT_OPTIONS: Array<{ value: NoticeSortKey; label: string }> = [
  { value: 'pub_date', label: '最新发布' },
  { value: 'relevance', label: 'AI 匹配从高到低' },
  { value: 'budget_desc', label: '预算从高到低' },
];

function resolveBudgetRange(range: BudgetRangeKey): { budget_min?: number; budget_max?: number } {
  if (range === '0-100') return { budget_max: 100 };
  if (range === '100-500') return { budget_min: 100, budget_max: 500 };
  if (range === '500-2000') return { budget_min: 500, budget_max: 2000 };
  if (range === '2000+') return { budget_min: 2000 };
  return {};
}

function getRelevanceReason(item: { extra_meta?: Record<string, unknown> }): string {
  const raw = item.extra_meta?.relevance_reason;
  return typeof raw === 'string' ? raw.trim() : '';
}

// 立项后跳转招标解读页时随路由带过去的提示（本页卸载后 toast 会丢失）
function buildConvertNavigateNotices(warnings: string[], alreadyExists: boolean): string[] {
  return alreadyExists ? ['该标讯此前已立项，已为您打开已有项目', ...warnings] : warnings;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
}

function formatCrawlCapsuleLabel(item: CrawlProgressItem): string {
  const shortName = item.site.length > 10 ? `${item.site.slice(0, 10)}…` : item.site;
  if (item.status === 'running') return `${shortName} 查找中...`;
  if (item.status === 'ok') {
    const count = item.crawled_count ?? 0;
    const dup = item.duplicates ?? 0;
    if (count > 0) return `${shortName} +${count}`;
    if (dup > 0) return `${shortName} 库内已有 ${dup}`;
    return `${shortName} 0 条`;
  }
  if (item.status === 'blocked') return `${shortName} 需官网验证`;
  if (item.status === 'manual') return `${shortName} 需官网浏览`;
  return `${shortName} 暂不可达`;
}

function getTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 公告类型徽标的色调：结果类为绿色，变更 / 终止类为橙色，其余（招标、采购公告等）为主色
function getNoticeTypeTone(noticeType?: string): Tone {
  const t = noticeType || '';
  if (/(中标|成交|候选人|结果)/.test(t)) {
    return 'success';
  }
  if (/(更正|变更|流标|废标|中止|终止|澄清)/.test(t)) {
    return 'warning';
  }
  return 'primary';
}

function formatOpenUntil(iso?: string | null): string {
  if (!iso) return '冷却中';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

function extractFilenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const lastSeg = parsed.pathname.split('/').filter(Boolean).pop();
    if (lastSeg) {
      return decodeURIComponent(lastSeg);
    }
  } catch {
    // 忽略非标准 URL
  }
  return url;
}

function isPublicExternalUrl(url?: string | null): boolean {
  const trimmed = (url || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (/^https?:\/\/manual\.local(?:\/|$)/i.test(trimmed)) return false;
  return true;
}

function openExternalUrl(url?: string | null): void {
  const trimmed = (url || '').trim();
  if (!isPublicExternalUrl(trimmed)) return;
  if (window.electronAPI?.openExternal) {
    window.electronAPI.openExternal(trimmed).catch(() => {
      window.open(trimmed, '_blank', 'noopener,noreferrer');
    });
    return;
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitMarkdownTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

/**
 * 纯前端安全分段渲染器：
 * 识别连续的 Markdown 表格块并渲染为带边框的 HTML <table>，其余文本按段落/标题整洁展示，
 * 绝不使用 dangerouslySetInnerHTML。
 */
function renderCleanedNoticeContent(content: string): ReactNode {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return (
      <div className="px-0 py-4 text-sm text-muted-foreground">
        暂无整理后的公告正文，可点击上方「查看官网原文」或使用「编辑整理字段」补充信息。
      </div>
    );
  }

  const lines = normalized.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const current = lines[i].trim();
    if (!current) {
      i += 1;
      continue;
    }

    // 检测 Markdown 表格块：表头行含 | 且下一行为 --- 分隔行
    if (
      current.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = splitMarkdownTableRow(current);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i].trim();
        if (!rowLine || !rowLine.includes('|')) break;
        rows.push(splitMarkdownTableRow(rowLine));
        i += 1;
      }

      const colCount = Math.max(
        headers.length,
        ...rows.map((r) => r.length),
      );

      blocks.push(
        <Table key={`tbl-${blockKey++}`} containerClassName="my-3.5">
            <TableHeader>
              <TableRow>
                {Array.from({ length: colCount }).map((_, colIdx) => (
                  <TableHead key={colIdx}>{headers[colIdx] || ''}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row, rowIdx) => (
                <TableRow key={rowIdx}>
                  {Array.from({ length: colCount }).map((__, colIdx) => (
                    <TableCell className="break-words" key={colIdx}>
                      {row[colIdx] || ''}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
        </Table>,
      );
      continue;
    }

    // 识别轻量标题行（Markdown # 或中文章节标号开头）
    const headingMatch = current.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(
        <div
          className={cn('mt-4 mb-2 leading-normal font-bold text-foreground', level <= 2 ? 'text-lg' : 'text-base')}
          key={`hd-${blockKey++}`}
        >
          {headingMatch[2]}
        </div>,
      );
      i += 1;
      continue;
    }

    // 合并相邻普通段落行
    const paraLines: string[] = [lines[i]];
    i += 1;
    while (i < lines.length) {
      const nextTrimmed = lines[i].trim();
      if (!nextTrimmed) break;
      if (/^#{1,4}\s+/.test(nextTrimmed)) break;
      if (
        nextTrimmed.includes('|') &&
        i + 1 < lines.length &&
        isTableSeparatorLine(lines[i + 1])
      ) {
        break;
      }
      paraLines.push(lines[i]);
      i += 1;
    }

    blocks.push(
      <p
        className="mb-3 text-base leading-relaxed whitespace-pre-wrap break-words text-body"
        key={`p-${blockKey++}`}
      >
        {paraLines.join('\n')}
      </p>,
    );
  }

  return <div>{blocks}</div>;
}

export default function NewsPage() {
  const navigate = useNavigate();
  const { isCompact } = useResponsive();
  const setCurrentProject = useAppStore((s) => s.setCurrentProject);
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);
  const canManageNews = hasPermission(user, 'news.manage', authRequired);
  const canCreateProject = hasPermission(user, 'project.create', authRequired);
  const canManageLlm = hasPermission(user, 'settings.llm', authRequired);

  const getLlmFailureFallback = useCallback(
    (actionLabel: string) =>
      canManageLlm
        ? `${actionLabel}失败，请前往「平台设置 → 模型配置」检查模型配置`
        : `${actionLabel}失败，请联系管理员在模型设置中完成配置`,
    [canManageLlm],
  );

  const initialNewsSnap = useTaskStore
    .getState()
    .getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY);

  // 导航与全局反馈
  const [activeTab, setActiveTabState] = useState<NewsTab>(initialNewsSnap?.activeTab ?? 'notices');
  // 供异步回调判断结果卡当前是否可见（结果卡可见时不再重复弹 toast）
  const activeTabRef = useRef<NewsTab>(activeTab);
  const setActiveTab = useCallback((nextTab: NewsTab) => {
    activeTabRef.current = nextTab;
    setActiveTabState(nextTab);
    useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, { activeTab: nextTab });
  }, []);
  const [error, setError] = useState<string>('');

  // 目录元数据（地区分布、官方招采站、时间窗口、公告类型、省份、浏览器状态）
  const [catalog, setCatalog] = useState<TenderCatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  // ========== Tab 1: 标讯搜索库 ==========
  const [showPortalNav, setShowPortalNav] = useState(false);
  const [portalNavRegion, setPortalNavRegion] = useState<string>('all');
  const [searchQ, setSearchQ] = useState('');
  const [searchNoticeType, setSearchNoticeType] = useState('');
  const [searchArea, setSearchArea] = useState('');
  const [searchSourceId, setSearchSourceId] = useState('');
  const [searchHasAnnex, setSearchHasAnnex] = useState(false);
  const [searchOnlyUnexpired, setSearchOnlyUnexpired] = useState(false);
  const [searchBudgetRange, setSearchBudgetRange] = useState<BudgetRangeKey>('');
  const [searchSortBy, setSearchSortBy] = useState<NoticeSortKey>('pub_date');
  const [searchTaskId, setSearchTaskId] = useState('');
  const [searchPage, setSearchPage] = useState(1);
  const [searchPageSize, setSearchPageSize] = useState(20);
  const [notices, setNotices] = useState<TenderNoticeItem[]>([]);
  const [noticesTotal, setNoticesTotal] = useState(0);
  const [libraryTotalCount, setLibraryTotalCount] = useState<number | null>(null);
  const [noticesLoading, setNoticesLoading] = useState(false);
  const [noticesError, setNoticesError] = useState('');
  const [exportingExcel, setExportingExcel] = useState(false);
  const [onboardRegion, setOnboardRegion] = useState<string>('all');
  const [onboardKeywords, setOnboardKeywords] = useState<string>('');
  const [showAiPickPanel, setShowAiPickPanelState] = useState<boolean>(
    Boolean(initialNewsSnap?.showAiPickPanel || initialNewsSnap?.aiPickResult || initialNewsSnap?.aiPickLoading),
  );
  // 同步记录面板的最新展开状态：函数式更新据此计算新值，store 写入放在 React 状态更新函数之外
  const showAiPickPanelRef = useRef(showAiPickPanel);
  const setShowAiPickPanel = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const val = typeof next === 'function' ? next(showAiPickPanelRef.current) : next;
    showAiPickPanelRef.current = val;
    setShowAiPickPanelState(val);
    useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, { showAiPickPanel: val });
  }, []);
  const [aiMatchThreshold, setAiMatchThresholdState] = useState<number>(
    () => usePreferencesStore.getState().defaultSemanticThreshold,
  );
  const setAiMatchThreshold = useCallback((val: number) => {
    setAiMatchThresholdState(val);
    usePreferencesStore.getState().updatePreferences({ defaultSemanticThreshold: val });
  }, []);
  const [aiPickLimit, setAiPickLimit] = useState<number>(30);
  const [aiPickLoading, setAiPickLoading] = useState<boolean>(Boolean(initialNewsSnap?.aiPickLoading));
  const [aiPickProgress, setAiPickProgress] = useState<AiPickProgressState | null>(
    initialNewsSnap?.aiPickProgress ?? null,
  );
  const [aiPickResult, setAiPickResult] = useState<ExtendedNoticeAIPickResponse | null>(
    initialNewsSnap?.aiPickResult ?? null,
  );
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingNoticeId, setDeletingNoticeId] = useState<string | null>(null);
  const [convertingId, setConvertingId] = useState<string | null>(
    initialNewsSnap?.convertingNoticeId ?? null,
  );
  const [convertProgress, setConvertProgress] = useState<ConvertProgressState | null>(
    initialNewsSnap?.convertProgress ?? null,
  );
  const [completedConvertProject, setCompletedConvertProject] =
    useState<CompletedConvertProjectState | null>(
      initialNewsSnap?.completedConvertProject ?? null,
    );

  // ========== Tab 2: 源头直采 ==========
  const [showMoreNoticeFilters, setShowMoreNoticeFilters] = useState(false);
  const [showSiteStatusGrid, setShowSiteStatusGrid] = useState(false);
  const [showAdvCrawl, setShowAdvCrawl] = useState(false);
  const [crawlerRegionFilter, setCrawlerRegionFilter] = useState<string>('all');
  const [siteSearchKeyword, setSiteSearchKeyword] = useState('');
  const [siteOnlySearchable, setSiteOnlySearchable] = useState(false);
  const [crawlLookbackHours, setCrawlLookbackHours] = useState<number>(
    () => usePreferencesStore.getState().defaultNewsLookbackHours,
  );
  const [crawlKeywords, setCrawlKeywords] = useState('');
  const [crawlMustContain, setCrawlMustContain] = useState('');
  const [crawlExclude, setCrawlExclude] = useState('');
  const [crawlMaxPages, setCrawlMaxPages] = useState<number>(
    () => usePreferencesStore.getState().defaultNewsMaxPages,
  );
  const [crawlPace, setCrawlPace] = useState<string>('fast');
  // 默认 false：填写关键词时严格过滤，仅入库命中关键词的标讯；开启时同时保留未命中公告并将命中项置顶
  const [crawlKeepUnmatched, setCrawlKeepUnmatched] = useState<boolean>(false);
  const [crawlTaskId, setCrawlTaskId] = useState<string | null>(initialNewsSnap?.crawlTaskId ?? null);
  const [crawlingTarget, setCrawlingTarget] = useState<string>(initialNewsSnap?.crawlingTarget || ''); // '' | 'net:...' | source.id
  const [crawlProgress, setCrawlProgress] = useState<CrawlProgressState | null>(
    initialNewsSnap?.crawlProgress ?? null,
  );
  const [crawlReport, setCrawlReport] = useState<CrawlReportState | null>(
    initialNewsSnap?.crawlReport ?? null,
  );
  const [resettingBreakerId, setResettingBreakerId] = useState<string>('');
  const crawlAbortRef = useRef<AbortController | null>(null);
  const crawlPollTokenRef = useRef(0);
  const aiPickPollTokenRef = useRef(0);
  const convertPollTokenRef = useRef(0);
  const hotRefreshPollTokenRef = useRef(0);
  const monitorTaskPollTokensRef = useRef<Record<string, number>>({});
  const noticesReqSeqRef = useRef(0);
  const hotReqSeqRef = useRef(0);
  const drawerReqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [cancellingTaskMap, setCancellingTaskMap] = useState<Record<string, boolean>>({});
  const setTaskCancelling = useCallback((key: string, value: boolean) => {
    setCancellingTaskMap((prev) => {
      if (Boolean(prev[key]) === value) return prev;
      const next = { ...prev };
      if (value) next[key] = true;
      else delete next[key];
      return next;
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const patchNewsSnapshot = useCallback((patch: Partial<NewsWorkspaceSnapshot>) => {
    useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, patch);
  }, []);

  const newsSnapshot = useTaskStore(
    (s) => s.pageSnapshots[NEWS_SNAPSHOT_KEY] as NewsWorkspaceSnapshot | undefined,
  );

  // ========== Tab 3: 今日热点/商机 ==========
  const [hotItems, setHotItems] = useState<HotItem[]>([]);
  const [hotCategory, setHotCategory] = useState<HotCategory>('all');
  const [hotLoading, setHotLoading] = useState(false);
  const [hotError, setHotError] = useState('');
  const [hotRefreshing, setHotRefreshing] = useState<boolean>(
    Boolean(initialNewsSnap?.hotRefreshing || initialNewsSnap?.hotRefreshProgress),
  );
  const [hotRefreshProgress, setHotRefreshProgress] = useState<HotRefreshProgressState | null>(
    initialNewsSnap?.hotRefreshProgress ?? null,
  );
  // total 为当前分类条数，all_count 为今日入库总数
  const [hotStats, setHotStats] = useState({ total: 0, all_count: 0, hot_count: 0, business_count: 0 });

  // ========== Tab 4: 监控任务 ==========
  const [tasks, setTasks] = useState<MonitorTaskItem[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksError, setTasksError] = useState('');
  const [schedulerStatus, setSchedulerStatus] = useState<NewsSchedulerStatus | null>(null);
  const [showProfileCard, setShowProfileCard] = useState(false);
  const [showAddTask, setShowAddTask] = useState(false);
  const [newTaskName, setNewTaskName] = useState('');
  const [newTaskKeywords, setNewTaskKeywords] = useState('');
  const [newTaskExclude, setNewTaskExclude] = useState('');
  const [newTaskMustContain, setNewTaskMustContain] = useState('');
  const [newTaskRegions, setNewTaskRegions] = useState<string[]>([]);
  const [newTaskSources, setNewTaskSources] = useState<string[]>([]);
  const [newTaskSiteRegionFilter, setNewTaskSiteRegionFilter] = useState<string>('all');
  const [newTaskCustomSites, setNewTaskCustomSites] = useState('');
  const [newTaskWebhook, setNewTaskWebhook] = useState('');
  const [newTaskLookback, setNewTaskLookback] = useState<number>(
    () => usePreferencesStore.getState().defaultNewsLookbackHours,
  );
  const [newTaskMaxPages, setNewTaskMaxPages] = useState<number>(
    () => usePreferencesStore.getState().defaultNewsMaxPages,
  );
  const [newTaskInterval, setNewTaskInterval] = useState<number>(60);
  const [creatingTask, setCreatingTask] = useState(false);
  const [runningTaskId, setRunningTaskId] = useState<string>(initialNewsSnap?.runningTaskId || '');
  const [taskActionLabel, setTaskActionLabel] = useState<string>(initialNewsSnap?.taskActionLabel || '');
  const [monitorTaskProgressMap, setMonitorTaskProgressMap] = useState<
    Record<string, MonitorTaskProgressState>
  >(() =>
    initialNewsSnap?.monitorTaskProgressMap &&
    typeof initialNewsSnap.monitorTaskProgressMap === 'object'
      ? initialNewsSnap.monitorTaskProgressMap
      : {},
  );
  const [companyProfile, setCompanyProfile] = useState<string>(() => {
    try {
      return localStorage.getItem(COMPANY_PROFILE_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [togglingTaskId, setTogglingTaskId] = useState<string | null>(null);
  const [viewingTaskId, setViewingTaskId] = useState<string | null>(null);
  const [confirmDeleteTask, setConfirmDeleteTask] = useState<MonitorTaskItem | null>(null);
  const [deletingTaskId, setDeletingTaskId] = useState<string | null>(null);
  const [deleteTaskError, setDeleteTaskError] = useState<string>('');
  const [editingTask, setEditingTask] = useState<MonitorTaskItem | null>(null);
  const [editTaskName, setEditTaskName] = useState('');
  const [editTaskKeywords, setEditTaskKeywords] = useState('');
  const [editTaskMustContain, setEditTaskMustContain] = useState('');
  const [editTaskExclude, setEditTaskExclude] = useState('');
  const [editTaskRegions, setEditTaskRegions] = useState<string[]>([]);
  const [editTaskSources, setEditTaskSources] = useState<string[]>([]);
  const [editTaskSiteRegionFilter, setEditTaskSiteRegionFilter] = useState<string>('all');
  const [editTaskCustomSites, setEditTaskCustomSites] = useState('');
  const [editTaskLookback, setEditTaskLookback] = useState<number>(72);
  const [editTaskMaxPages, setEditTaskMaxPages] = useState<number>(2);
  const [editTaskInterval, setEditTaskInterval] = useState<number>(60);
  const [editTaskWebhook, setEditTaskWebhook] = useState('');
  const [editTaskEnabled, setEditTaskEnabled] = useState<boolean>(true);
  const [editTaskError, setEditTaskError] = useState<string>('');
  const [savingEditTask, setSavingEditTask] = useState(false);
  // 打开编辑弹窗时的表单快照，用于判断是否有未保存修改（有修改时 Esc 不关闭）
  const editTaskInitialSnapshotRef = useRef('');
  const editTaskFormSnapshot = JSON.stringify([
    editTaskName,
    editTaskKeywords,
    editTaskMustContain,
    editTaskExclude,
    editTaskRegions,
    editTaskSources,
    editTaskCustomSites,
    editTaskLookback,
    editTaskMaxPages,
    editTaskInterval,
    editTaskWebhook,
    editTaskEnabled,
  ]);
  const editTaskDirty = Boolean(editingTask) && editTaskFormSnapshot !== editTaskInitialSnapshotRef.current;
  const [taskPreviewTitle, setTaskPreviewTitle] = useState<string>(initialNewsSnap?.taskPreviewTitle || '');
  const [taskPreviewTaskId, setTaskPreviewTaskId] = useState<string>(initialNewsSnap?.taskPreviewTaskId || '');
  const [taskPreviewItems, setTaskPreviewItems] = useState<TenderNoticeItem[]>(
    Array.isArray(initialNewsSnap?.taskPreviewItems) ? initialNewsSnap.taskPreviewItems : [],
  );

  // 卸载后在后台结束的长请求更新快照时，自动同步到重新挂载的页面
  useEffect(() => {
    if (!newsSnapshot) return;
    if ('crawlTaskId' in newsSnapshot) setCrawlTaskId(newsSnapshot.crawlTaskId ?? null);
    if ('crawlingTarget' in newsSnapshot) setCrawlingTarget(newsSnapshot.crawlingTarget || '');
    if ('crawlProgress' in newsSnapshot) setCrawlProgress(newsSnapshot.crawlProgress ?? null);
    if ('crawlReport' in newsSnapshot) setCrawlReport(newsSnapshot.crawlReport ?? null);
    if ('aiPickLoading' in newsSnapshot) setAiPickLoading(Boolean(newsSnapshot.aiPickLoading));
    if ('aiPickProgress' in newsSnapshot) setAiPickProgress(newsSnapshot.aiPickProgress ?? null);
    if ('aiPickResult' in newsSnapshot) setAiPickResult(newsSnapshot.aiPickResult ?? null);
    if ('hotRefreshing' in newsSnapshot) setHotRefreshing(Boolean(newsSnapshot.hotRefreshing));
    if ('hotRefreshProgress' in newsSnapshot) {
      setHotRefreshProgress(newsSnapshot.hotRefreshProgress ?? null);
    }
    if ('runningTaskId' in newsSnapshot) setRunningTaskId(newsSnapshot.runningTaskId || '');
    if ('taskActionLabel' in newsSnapshot) setTaskActionLabel(newsSnapshot.taskActionLabel || '');
    if ('monitorTaskProgressMap' in newsSnapshot) {
      setMonitorTaskProgressMap(
        newsSnapshot.monitorTaskProgressMap && typeof newsSnapshot.monitorTaskProgressMap === 'object'
          ? newsSnapshot.monitorTaskProgressMap
          : {},
      );
    }
    if ('taskPreviewTitle' in newsSnapshot) setTaskPreviewTitle(newsSnapshot.taskPreviewTitle || '');
    if ('taskPreviewTaskId' in newsSnapshot) setTaskPreviewTaskId(newsSnapshot.taskPreviewTaskId || '');
    if ('taskPreviewItems' in newsSnapshot) {
      setTaskPreviewItems(Array.isArray(newsSnapshot.taskPreviewItems) ? newsSnapshot.taskPreviewItems : []);
    }
    if ('convertingNoticeId' in newsSnapshot) setConvertingId(newsSnapshot.convertingNoticeId ?? null);
    if ('convertProgress' in newsSnapshot) setConvertProgress(newsSnapshot.convertProgress ?? null);
    if ('completedConvertProject' in newsSnapshot) {
      setCompletedConvertProject(newsSnapshot.completedConvertProject ?? null);
    }
  }, [newsSnapshot]);
  const prevTaskRunMapRef = useRef<Map<string, string>>(new Map());
  const prevTotalCountRef = useRef<number | null>(null);
  const taskPollBootedRef = useRef(false);

  // ========== 右侧公告详情抽屉 ==========
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerOpenRef = useRef(false);
  useEffect(() => {
    drawerOpenRef.current = drawerOpen;
  }, [drawerOpen]);
  const [drawerNotice, setDrawerNotice] = useState<TenderNoticeItem | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [drawerError, setDrawerError] = useState('');
  const [downloadAnnexOnConvert, setDownloadAnnexOnConvert] = useState(true);
  const [isEditingNotice, setIsEditingNotice] = useState(false);
  const [savingNoticeEdit, setSavingNoticeEdit] = useState(false);
  const [editForm, setEditForm] = useState<UpdateNoticeRequest>({});

  // ========== 人工补录弹窗 ==========
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [manualTitle, setManualTitle] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [manualSourceId, setManualSourceId] = useState('custom');
  const [manualCustomSource, setManualCustomSource] = useState('');
  const [manualPubDate, setManualPubDate] = useState(getTodayIso);
  const [manualProjectCode, setManualProjectCode] = useState('');
  const [manualContent, setManualContent] = useState('');
  const [manualSubmitting, setManualSubmitting] = useState(false);
  const [manualError, setManualError] = useState('');

  const closeDetailDrawer = useCallback(() => {
    drawerReqSeqRef.current += 1;
    setDrawerOpen(false);
    setDrawerLoading(false);
    setDrawerError('');
  }, []);

  // 页面同一时间只保留一条操作通知：固定 id，新通知替换旧通知并重新计时
  const showToast = useCallback((message: string, tone: ToastTone = 'success') => {
    if (tone === 'warning') toast.warning(message, { id: NEWS_TOAST_ID, duration: 8000 });
    else if (tone === 'info') toast.info(message, { id: NEWS_TOAST_ID });
    else toast.success(message, { id: NEWS_TOAST_ID });
  }, []);

  // 结果卡所在 Tab 正在显示时不再弹 toast，只在切走 Tab、后台完成等看不到结果卡时提示
  const showToastUnlessTabVisible = useCallback(
    (tab: NewsTab, message: string) => {
      if (activeTabRef.current !== tab) showToast(message);
    },
    [showToast],
  );

  // 全局报错显示在通知层（顶栏下方），滚动到列表底部操作时也能看到；
  // 一直保留到用户关闭（同时清空 error）或被下一条报错替换，离开本页时一并移除
  useEffect(() => {
    if (!error) {
      toast.dismiss(NEWS_ERROR_TOAST_ID);
      return;
    }
    const llmRelated = isLlmConfigErrorText(error);
    const displayError =
      llmRelated && !canManageLlm && !error.includes('管理员')
        ? `${error}（请联系管理员配置 AI 模型）`
        : error;
    toast.error(<span role="alert">{displayError}</span>, {
      id: NEWS_ERROR_TOAST_ID,
      duration: Infinity,
      action:
        llmRelated && canManageLlm ? (
          <Button
            variant="danger"
            size="sm"
            type="button"
            className="ml-auto shrink-0"
            onClick={() => navigate('/settings?tab=llm')}
          >
            前往配置模型
          </Button>
        ) : undefined,
      onDismiss: () => setError(''),
    });
  }, [error, canManageLlm, navigate]);

  useEffect(
    () => () => {
      toast.dismiss(NEWS_ERROR_TOAST_ID);
    },
    [],
  );

  useEffect(() => {
    try {
      localStorage.setItem(COMPANY_PROFILE_STORAGE_KEY, companyProfile);
    } catch {
      // 忽略受限存储环境
    }
  }, [companyProfile]);


  // ========== 数据加载 ==========
  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const res = await newsApi.getCatalog();
      setCatalog(res.data);
    } catch (e) {
      setError(getApiErrorMessage(e, '加载招采渠道目录失败'));
    } finally {
      setCatalogLoading(false);
    }
  }, []);

  const loadSchedulerStatus = useCallback(async () => {
    try {
      const res = await newsApi.getSchedulerStatus();
      setSchedulerStatus(res.data);
    } catch {
      // 调度器状态接口异常不打断主页面
    }
  }, []);

  const refreshUnfilteredLibraryTotal = useCallback(async () => {
    try {
      const res = await newsApi.searchNotices({ page: 1, page_size: 1 });
      if (!mountedRef.current) return;
      const total = res.data.total || 0;
      setLibraryTotalCount(total);
      prevTotalCountRef.current = total;
    } catch {
      // 忽略轻量总量探测失败
    }
  }, []);

  const loadNotices = useCallback(
    async (overrides?: {
      q?: string;
      notice_type?: string;
      area?: string;
      source_id?: string;
      has_annex?: boolean;
      only_unexpired?: boolean;
      budget_range?: BudgetRangeKey;
      sort_by?: NoticeSortKey;
      task_id?: string;
      page?: number;
      page_size?: number;
    }) => {
      const seq = ++noticesReqSeqRef.current;
      setNoticesLoading(true);
      try {
        const qVal = overrides?.q !== undefined ? overrides.q : searchQ;
        const typeVal = overrides?.notice_type !== undefined ? overrides.notice_type : searchNoticeType;
        const areaVal = overrides?.area !== undefined ? overrides.area : searchArea;
        const srcVal = overrides?.source_id !== undefined ? overrides.source_id : searchSourceId;
        const annexVal = overrides?.has_annex !== undefined ? overrides.has_annex : searchHasAnnex;
        const unexpiredVal =
          overrides?.only_unexpired !== undefined ? overrides.only_unexpired : searchOnlyUnexpired;
        const budgetRangeVal =
          overrides?.budget_range !== undefined ? overrides.budget_range : searchBudgetRange;
        const sortVal = overrides?.sort_by !== undefined ? overrides.sort_by : searchSortBy;
        const taskVal = overrides?.task_id !== undefined ? overrides.task_id : searchTaskId;
        const pageVal = overrides?.page !== undefined ? overrides.page : searchPage;
        const pageSizeVal = overrides?.page_size !== undefined ? overrides.page_size : searchPageSize;
        const { budget_min, budget_max } = resolveBudgetRange(budgetRangeVal);

        const res = await newsApi.searchNotices({
          q: qVal.trim() || undefined,
          notice_type: typeVal || undefined,
          area: areaVal || undefined,
          source_id: srcVal || undefined,
          has_annex: annexVal ? true : undefined,
          only_unexpired: unexpiredVal ? true : undefined,
          budget_min,
          budget_max,
          sort_by: sortVal || 'pub_date',
          task_id: taskVal || undefined,
          page: pageVal,
          page_size: pageSizeVal,
        });
        if (!mountedRef.current || noticesReqSeqRef.current !== seq) return;
        setNotices(res.data.items || []);
        setNoticesTotal(res.data.total || 0);
        setNoticesError('');
        // 在无筛选条件下记录库内总量快照，供后台定时巡检轮询比对新入库条数及空态区分
        if (
          !qVal.trim() &&
          !typeVal &&
          !areaVal &&
          !srcVal &&
          !annexVal &&
          !unexpiredVal &&
          !budgetRangeVal &&
          !taskVal
        ) {
          const total = res.data.total || 0;
          prevTotalCountRef.current = total;
          setLibraryTotalCount(total);
        }
      } catch (e) {
        if (!mountedRef.current || noticesReqSeqRef.current !== seq) return;
        // 失败在列表区域显示错误与重试，不能落到「标讯库还是空的」引导
        setNoticesError(getApiErrorMessage(e, '检索标讯库失败'));
      } finally {
        if (mountedRef.current && noticesReqSeqRef.current === seq) {
          setNoticesLoading(false);
        }
      }
    },
    [
      searchQ,
      searchNoticeType,
      searchArea,
      searchSourceId,
      searchHasAnnex,
      searchOnlyUnexpired,
      searchBudgetRange,
      searchSortBy,
      searchTaskId,
      searchPage,
      searchPageSize,
    ],
  );

  const loadTasks = useCallback(async () => {
    try {
      const res = await newsApi.listTasks();
      if (!mountedRef.current) return;
      const nextTasks = res.data.tasks || [];
      setTasks(nextTasks);
      setTasksError('');
      setTasksLoaded(true);
      if (!taskPollBootedRef.current) {
        const snapshot = new Map<string, string>();
        for (const t of nextTasks) {
          if (t.last_run_at) snapshot.set(t.id, t.last_run_at);
        }
        prevTaskRunMapRef.current = snapshot;
        taskPollBootedRef.current = true;
      }
    } catch (e) {
      if (!mountedRef.current) return;
      // 失败在任务列表区域显示错误与重试，避免显示成「暂无监控任务」
      setTasksError(getApiErrorMessage(e, '加载监控任务失败'));
      setTasksLoaded(true);
    }
  }, []);

  const loadTodayHot = useCallback(async (category: HotCategory = hotCategory) => {
    const seq = ++hotReqSeqRef.current;
    setHotLoading(true);
    try {
      const res = await newsApi.todayHot(category, 50);
      if (!mountedRef.current || hotReqSeqRef.current !== seq) return;
      const data = res.data;
      setHotItems(data.items || []);
      setHotStats({
        total: data.total || 0,
        all_count: data.all_count || 0,
        hot_count: data.hot_count || 0,
        business_count: data.business_count || 0,
      });
      setHotError('');
    } catch (e) {
      if (!mountedRef.current || hotReqSeqRef.current !== seq) return;
      setHotError(getApiErrorMessage(e, '加载今日热点失败'));
    } finally {
      if (mountedRef.current && hotReqSeqRef.current === seq) {
        setHotLoading(false);
      }
    }
  }, [hotCategory]);

  const pollCrawlTask = useCallback(
    async (taskId: string, targetLabel: string, usedKeywords: string, usedRegion: string = '') => {
      const token = ++crawlPollTokenRef.current;

      const clearCrawlState = () => {
        setCrawlTaskId(null);
        setCrawlingTarget('');
        setCrawlProgress(null);
        patchNewsSnapshot({
          crawlTaskId: null,
          crawlingTarget: '',
          crawlProgress: null,
        });
      };

      await runSafeTaskPoll({
        taskId,
        intervalMs: 1200,
        isActive: () => mountedRef.current && crawlPollTokenRef.current === token,
        onProgress: (task) => {
          const nextProgress = buildCrawlProgressFromTask(task, targetLabel);
          setCrawlProgress(nextProgress);
          patchNewsSnapshot({
            crawlTaskId: taskId,
            crawlProgress: nextProgress,
          });
        },
        onTerminal: async (task) => {
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const reportData = (task.result || {}) as DirectCrawlResponse;
            const nextReport: CrawlReportState = {
              targetLabel,
              usedKeywords,
              usedRegion,
              data: reportData,
            };
            setCrawlTaskId(null);
            setCrawlingTarget('');
            setCrawlProgress(null);
            setCrawlReport(nextReport);
            patchNewsSnapshot({
              crawlTaskId: null,
              crawlingTarget: '',
              crawlProgress: null,
              crawlReport: nextReport,
            });
            const savedCount = reportData.saved_count ?? 0;
            showToastUnlessTabVisible('crawler', `「${targetLabel}」查找完成，新增入库 ${savedCount} 条`);
            if (savedCount > 0) {
              const firstTitle = reportData.results?.[0]?.title || '';
              void showDesktopNotification(
                `标讯更新完成：新增 ${savedCount} 条招投标商机`,
                firstTitle ? `来源「${targetLabel}」：${firstTitle}` : `「${targetLabel}」已新增入库 ${savedCount} 条标讯`,
              );
            }
            void loadCatalog();
            void loadNotices({ page: 1 });
            void refreshUnfilteredLibraryTotal();
            return;
          }

          clearCrawlState();
          if (task.status === 'cancelled') {
            void loadCatalog();
            void loadNotices({ page: 1 });
            void refreshUnfilteredLibraryTotal();
            return;
          }
          setError(task.error || `查找「${targetLabel}」标讯失败`);
        },
        onFatalError: (reason, message) => {
          if (reason === 'not_found') {
            useTaskStore.getState().markTaskConsumed(taskId);
          }
          clearCrawlState();
          if (reason !== 'not_found') {
            setError(message);
          }
        },
      });
    },
    [loadCatalog, loadNotices, patchNewsSnapshot, refreshUnfilteredLibraryTotal, showToastUnlessTabVisible],
  );

  const pollAiPickTask = useCallback(
    async (taskId: string) => {
      const token = ++aiPickPollTokenRef.current;

      const clearAiPickState = () => {
        setAiPickLoading(false);
        setAiPickProgress(null);
        patchNewsSnapshot({
          aiPickLoading: false,
          aiPickTaskId: null,
          aiPickProgress: null,
        });
      };

      await runSafeTaskPoll({
        taskId,
        intervalMs: 900,
        isActive: () => mountedRef.current && aiPickPollTokenRef.current === token,
        onProgress: (task) => {
          const nextProgress: AiPickProgressState = {
            taskId,
            progress: Math.max(0.05, Math.min(0.99, task.progress || 0.1)),
            message: task.progress_message || '正在使用 AI 逐条评估标讯...',
            elapsedSeconds: Math.max(0, Math.round(task.elapsed_seconds || 0)),
          };
          setAiPickLoading(true);
          setAiPickProgress(nextProgress);
          patchNewsSnapshot({
            aiPickLoading: true,
            aiPickTaskId: taskId,
            aiPickProgress: nextProgress,
            showAiPickPanel: true,
          });
        },
        onTerminal: async (task) => {
          useTaskStore.getState().markTaskConsumed(taskId);
          setAiPickLoading(false);
          setAiPickProgress(null);

          if (task.status === 'completed') {
            const resultData = (task.result || {}) as ExtendedNoticeAIPickResponse;
            if (resultData.success === false) {
              patchNewsSnapshot({
                aiPickLoading: false,
                aiPickTaskId: null,
                aiPickProgress: null,
              });
              setError(resultData.error || getLlmFailureFallback('AI 挑标'));
              return;
            }
            setAiPickResult(resultData);
            setShowAiPickPanel(true);
            patchNewsSnapshot({
              aiPickLoading: false,
              aiPickTaskId: null,
              aiPickProgress: null,
              aiPickResult: resultData,
              showAiPickPanel: true,
            });
            const matched = resultData.matched_count ?? (resultData.items?.length || 0);
            const scanned = resultData.scanned_count ?? 0;
            const failedBatches = resultData.failed_batches ?? 0;
            const warningText = resultData.warnings?.length ? resultData.warnings.join('；') : '';
            if (failedBatches > 0 || warningText) {
              showToast(
                `AI 挑标完成（部分批次失败）：评估 ${scanned} 条，命中 ${matched} 条。${warningText || `有 ${failedBatches} 个批次评分失败`}`,
                'warning',
              );
            } else {
              showToastUnlessTabVisible('notices', `AI 挑标完成：评估 ${scanned} 条标讯，命中 ${matched} 条高匹配商机`);
            }
            void loadNotices();
            return;
          }

          patchNewsSnapshot({
            aiPickLoading: false,
            aiPickTaskId: null,
            aiPickProgress: null,
          });
          if (task.status === 'cancelled') {
            showToast('AI 挑标任务已取消', 'info');
          } else {
            setError(task.error || getLlmFailureFallback('AI 挑标'));
          }
        },
        onFatalError: (reason, message) => {
          if (reason === 'not_found') {
            useTaskStore.getState().markTaskConsumed(taskId);
          }
          clearAiPickState();
          if (reason !== 'not_found') {
            setError(message);
          }
        },
      });
    },
    [getLlmFailureFallback, loadNotices, patchNewsSnapshot, setShowAiPickPanel, showToast, showToastUnlessTabVisible],
  );

  const pollConvertToProjectTask = useCallback(
    async (
      taskId: string,
      noticeId: string,
      noticeTitle: string,
      autoNavigateOnComplete: boolean,
    ) => {
      const token = ++convertPollTokenRef.current;

      const reportConvertError = (msg: string) => {
        if (drawerOpenRef.current) {
          setDrawerError(msg);
        } else {
          setError(msg);
        }
      };

      const clearConvertState = () => {
        setConvertingId(null);
        setConvertProgress(null);
        patchNewsSnapshot({
          convertingNoticeId: null,
          convertTaskId: null,
          convertProgress: null,
        });
      };

      await runSafeTaskPoll({
        taskId,
        intervalMs: 800,
        isActive: () => mountedRef.current && convertPollTokenRef.current === token,
        onProgress: (task) => {
          const nextProgress: ConvertProgressState = {
            taskId,
            noticeId,
            title: noticeTitle,
            progress: Math.max(0.05, Math.min(0.99, task.progress || 0.1)),
            message: task.progress_message || '正在立项并拉取公开附件...',
            elapsedSeconds: Math.max(0, Math.round(task.elapsed_seconds || 0)),
          };
          setConvertingId(noticeId || '__bg_convert__');
          setConvertProgress(nextProgress);
          patchNewsSnapshot({
            convertingNoticeId: noticeId || '__bg_convert__',
            convertTaskId: taskId,
            convertProgress: nextProgress,
          });
        },
        onTerminal: async (task) => {
          useTaskStore.getState().markTaskConsumed(taskId);
          setConvertingId(null);
          setConvertProgress(null);

          if (task.status === 'completed') {
            const resultData = (task.result || {}) as {
              success?: boolean;
              project_id?: string;
              name?: string;
              status?: string;
              created_at?: string;
              workflow?: import('../services/api').ProjectWorkflow;
              warnings?: string[];
              already_exists?: boolean;
            };
            if (resultData?.success && resultData.project_id) {
              const projName = resultData.name || noticeTitle;
              const warnings = Array.isArray(resultData.warnings)
                ? resultData.warnings.filter(Boolean)
                : [];
              useAppStore.getState().upsertProject({
                id: resultData.project_id,
                name: projName,
                status: resultData.status || 'interpreting',
                created_at: resultData.created_at || new Date().toISOString(),
                workflow: resultData.workflow,
              });
              void useAppStore.getState().refreshProjects().catch(() => undefined);

              const completedBanner: CompletedConvertProjectState = {
                projectId: resultData.project_id,
                name: projName,
                warnings,
                alreadyExists: Boolean(resultData.already_exists),
              };
              setCompletedConvertProject(completedBanner);
              patchNewsSnapshot({
                convertingNoticeId: null,
                convertTaskId: null,
                convertProgress: null,
                completedConvertProject: autoNavigateOnComplete ? null : completedBanner,
              });

              if (autoNavigateOnComplete) {
                setCurrentProject(resultData.project_id);
                closeDetailDrawer();
                // 本页即将卸载，提示通过路由 state 带到招标解读页显示
                const navNotices = buildConvertNavigateNotices(warnings, Boolean(resultData.already_exists));
                navigate('/interpret', {
                  state: navNotices.length > 0 ? { notices: navNotices } : undefined,
                });
              }
              // 未自动跳转时由页面顶部的立项完成横幅提示，不再重复弹 toast
              return;
            }
            patchNewsSnapshot({
              convertingNoticeId: null,
              convertTaskId: null,
              convertProgress: null,
            });
            reportConvertError('立项失败，未返回有效项目编号');
            return;
          }

          patchNewsSnapshot({
            convertingNoticeId: null,
            convertTaskId: null,
            convertProgress: null,
          });
          if (task.status === 'cancelled') {
            showToast('一键立项任务已取消', 'info');
          } else {
            reportConvertError(task.error || '一键立项失败');
          }
        },
        onFatalError: (reason, message) => {
          if (reason === 'not_found') {
            useTaskStore.getState().markTaskConsumed(taskId);
          }
          clearConvertState();
          if (reason !== 'not_found') {
            reportConvertError(message);
          }
        },
      });
    },
    [closeDetailDrawer, navigate, patchNewsSnapshot, setCurrentProject, showToast],
  );

  const handleCancelAiPick = async () => {
    if (cancellingTaskMap['ai_pick']) return;
    const activeTaskId =
      aiPickProgress?.taskId ||
      useTaskStore.getState().getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY)?.aiPickTaskId;
    setTaskCancelling('ai_pick', true);
    try {
      let alreadyEnded = false;
      if (activeTaskId) {
        try {
          const cancelRes = await tasksApi.cancel(activeTaskId);
          alreadyEnded = cancelRes.data?.cancelled === false;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status !== 404) {
            setError(getApiErrorMessage(e, '取消 AI 挑标任务失败'));
            return;
          }
          alreadyEnded = true;
        }
        useTaskStore.getState().markTaskConsumed(activeTaskId);
      }
      aiPickPollTokenRef.current += 1;
      setAiPickLoading(false);
      setAiPickProgress(null);
      patchNewsSnapshot({
        aiPickLoading: false,
        aiPickTaskId: null,
        aiPickProgress: null,
      });
      showToast(alreadyEnded ? 'AI 挑标任务已结束' : '已取消 AI 挑标任务', 'info');
    } finally {
      setTaskCancelling('ai_pick', false);
    }
  };

  const handleCancelConvert = async () => {
    if (cancellingTaskMap['convert']) return;
    const activeTaskId =
      convertProgress?.taskId ||
      useTaskStore.getState().getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY)?.convertTaskId;
    setTaskCancelling('convert', true);
    try {
      let alreadyEnded = false;
      if (activeTaskId) {
        try {
          const cancelRes = await tasksApi.cancel(activeTaskId);
          alreadyEnded = cancelRes.data?.cancelled === false;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status !== 404) {
            const msg = getApiErrorMessage(e, '取消立项任务失败');
            if (drawerOpenRef.current) setDrawerError(msg);
            else setError(msg);
            return;
          }
          alreadyEnded = true;
        }
        useTaskStore.getState().markTaskConsumed(activeTaskId);
      }
      convertPollTokenRef.current += 1;
      setConvertingId(null);
      setConvertProgress(null);
      patchNewsSnapshot({
        convertingNoticeId: null,
        convertTaskId: null,
        convertProgress: null,
      });
      void useAppStore.getState().refreshProjects().catch(() => undefined);
      showToast(alreadyEnded ? '立项任务已结束' : '已取消立项任务', 'info');
    } finally {
      setTaskCancelling('convert', false);
    }
  };

  const upsertMonitorTaskProgress = useCallback((entry: MonitorTaskProgressState) => {
    setMonitorTaskProgressMap((prev) => ({ ...prev, [entry.monitorTaskId]: entry }));
    useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, (prev) => {
      const prevMap =
        prev.monitorTaskProgressMap && typeof prev.monitorTaskProgressMap === 'object'
          ? (prev.monitorTaskProgressMap as Record<string, MonitorTaskProgressState>)
          : {};
      return {
        ...prev,
        monitorTaskProgressMap: {
          ...prevMap,
          [entry.monitorTaskId]: entry,
        },
      };
    });
  }, []);

  const removeMonitorTaskProgress = useCallback((monitorTaskId: string) => {
    setMonitorTaskProgressMap((prev) => {
      if (!(monitorTaskId in prev)) return prev;
      const next = { ...prev };
      delete next[monitorTaskId];
      return next;
    });
    useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, (prev) => {
      const prevMap =
        prev.monitorTaskProgressMap && typeof prev.monitorTaskProgressMap === 'object'
          ? (prev.monitorTaskProgressMap as Record<string, MonitorTaskProgressState>)
          : {};
      if (!(monitorTaskId in prevMap)) return prev;
      const nextMap = { ...prevMap };
      delete nextMap[monitorTaskId];
      return {
        ...prev,
        monitorTaskProgressMap: nextMap,
      };
    });
  }, []);

  const pollHotRefreshTask = useCallback(
    async (taskId: string) => {
      const token = ++hotRefreshPollTokenRef.current;

      const clearHotRefreshState = () => {
        setHotRefreshing(false);
        setHotRefreshProgress(null);
        patchNewsSnapshot({
          hotRefreshing: false,
          hotRefreshTaskId: null,
          hotRefreshProgress: null,
        });
      };

      await runSafeTaskPoll({
        taskId,
        intervalMs: 900,
        isActive: () => mountedRef.current && hotRefreshPollTokenRef.current === token,
        onProgress: (task) => {
          const nextProgress: HotRefreshProgressState = {
            taskId,
            progress: Math.max(0.05, Math.min(0.99, task.progress || 0.1)),
            message: task.progress_message || '正在刷新今日热点源...',
            elapsedSeconds: Math.max(0, Math.round(task.elapsed_seconds || 0)),
          };
          setHotRefreshing(true);
          setHotRefreshProgress(nextProgress);
          patchNewsSnapshot({
            hotRefreshing: true,
            hotRefreshTaskId: taskId,
            hotRefreshProgress: nextProgress,
          });
        },
        onTerminal: async (task) => {
          useTaskStore.getState().markTaskConsumed(taskId);
          clearHotRefreshState();

          if (task.status === 'completed') {
            const resultData = (task.result || {}) as {
              success?: boolean;
              message?: string;
              tasks_count?: number;
              items_count?: number;
            };
            if (resultData.success === false) {
              setError(resultData.message || '刷新今日热点失败');
              return;
            }
            await loadTodayHot();
            void loadNotices();
            void refreshUnfilteredLibraryTotal();
            void loadTasks();
            showToast(resultData.message || '今日热点/商机已刷新');
            return;
          }

          if (task.status === 'cancelled') {
            showToast('已取消刷新今日热点任务', 'info');
            void loadTodayHot();
            void loadNotices();
            void refreshUnfilteredLibraryTotal();
            return;
          }

          setError(task.error || '刷新今日热点失败');
        },
        onFatalError: (reason, message) => {
          if (reason === 'not_found') {
            useTaskStore.getState().markTaskConsumed(taskId);
          }
          clearHotRefreshState();
          if (reason !== 'not_found') {
            setError(message);
          }
        },
      });
    },
    [loadNotices, loadTasks, loadTodayHot, patchNewsSnapshot, refreshUnfilteredLibraryTotal, showToast],
  );

  const handleCancelHotRefresh = async () => {
    if (cancellingTaskMap['hot_refresh']) return;
    const activeTaskId =
      hotRefreshProgress?.taskId ||
      useTaskStore.getState().getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY)
        ?.hotRefreshTaskId;
    setTaskCancelling('hot_refresh', true);
    try {
      let alreadyEnded = false;
      if (activeTaskId) {
        try {
          const cancelRes = await tasksApi.cancel(activeTaskId);
          alreadyEnded = cancelRes.data?.cancelled === false;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status !== 404) {
            setError(getApiErrorMessage(e, '取消今日热点刷新任务失败'));
            return;
          }
          alreadyEnded = true;
        }
        useTaskStore.getState().markTaskConsumed(activeTaskId);
      }
      hotRefreshPollTokenRef.current += 1;
      setHotRefreshing(false);
      setHotRefreshProgress(null);
      patchNewsSnapshot({
        hotRefreshing: false,
        hotRefreshTaskId: null,
        hotRefreshProgress: null,
      });
      showToast(
        alreadyEnded
          ? '今日热点刷新任务已结束'
          : '已取消今日热点刷新任务（已完成站点数据已保存）',
        'info',
      );
      void loadTodayHot();
      void loadNotices();
      void refreshUnfilteredLibraryTotal();
    } finally {
      setTaskCancelling('hot_refresh', false);
    }
  };

  const pollMonitorBgTask = useCallback(
    async (params: {
      taskId: string;
      monitorTaskId: string;
      taskType: 'news_task_run' | 'news_semantic_filter';
      taskName: string;
      threshold?: number;
    }) => {
      const { taskId, monitorTaskId, taskType, taskName, threshold } = params;
      const token = (monitorTaskPollTokensRef.current[monitorTaskId] || 0) + 1;
      monitorTaskPollTokensRef.current[monitorTaskId] = token;

      const clearMonitorRowState = () => {
        removeMonitorTaskProgress(monitorTaskId);
        setRunningTaskId((prev) => (prev === monitorTaskId ? '' : prev));
        setTaskActionLabel('');
        patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
      };

      await runSafeTaskPoll({
        taskId,
        intervalMs: 900,
        isActive: () =>
          mountedRef.current && monitorTaskPollTokensRef.current[monitorTaskId] === token,
        onProgress: (bg) => {
          const nextProgress: MonitorTaskProgressState = {
            taskId,
            monitorTaskId,
            taskType,
            taskName,
            progress: Math.max(0.05, Math.min(0.99, bg.progress || 0.1)),
            message:
              bg.progress_message ||
              (taskType === 'news_task_run'
                ? `正在更新任务「${taskName}」的最新标讯...`
                : `正在对任务「${taskName}」执行 AI 挑标评估...`),
            elapsedSeconds: Math.max(0, Math.round(bg.elapsed_seconds || 0)),
            threshold,
          };
          upsertMonitorTaskProgress(nextProgress);
        },
        onTerminal: async (bg) => {
          useTaskStore.getState().markTaskConsumed(taskId);
          removeMonitorTaskProgress(monitorTaskId);
          setRunningTaskId((prev) => (prev === monitorTaskId ? '' : prev));
          setTaskActionLabel('');

          if (bg.status === 'completed') {
            const resultObj = (bg.result || {}) as {
              success?: boolean;
              data?: Record<string, any>;
              error?: string;
            };
            if (resultObj.success === false) {
              patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
              setError(
                resultObj.error ||
                  (taskType === 'news_task_run'
                    ? `更新任务「${taskName}」失败`
                    : getLlmFailureFallback(`任务「${taskName}」AI 挑标`)),
              );
              return;
            }
            const data = (resultObj.data || {}) as Record<string, any>;
            if (taskType === 'news_task_run') {
              const saved = Number(data.saved_count ?? 0);
              const crawled = Number(data.total_crawled ?? 0);
              let items: TenderNoticeItem[] = Array.isArray(data.results) ? data.results : [];
              try {
                const listRes = await newsApi.listResults(monitorTaskId);
                if (Array.isArray(listRes.data?.results)) {
                  items = listRes.data.results;
                }
              } catch {
                // 使用结果中的列表兜底
              }
              const previewTitle = `任务「${taskName}」最新更新结果`;
              patchNewsSnapshot({
                runningTaskId: '',
                taskActionLabel: '',
                taskPreviewTitle: previewTitle,
                taskPreviewTaskId: monitorTaskId,
                taskPreviewItems: items,
              });
              if (saved > 0) {
                const firstTitle = items[0]?.title || '';
                void showDesktopNotification(
                  `监控任务发现 ${saved} 条新商机`,
                  firstTitle
                    ? `任务「${taskName}」：${firstTitle}`
                    : `任务「${taskName}」本次新增入库 ${saved} 条标讯`,
                );
              }
              if (mountedRef.current) {
                setTaskPreviewTitle(previewTitle);
                setTaskPreviewTaskId(monitorTaskId);
                setTaskPreviewItems(items);
                showToastUnlessTabVisible('tasks', `「${taskName}」更新完成：扫描 ${crawled} 条，新增入库 ${saved} 条`);
                await loadTasks();
                void loadNotices({ page: 1 });
                void refreshUnfilteredLibraryTotal();
                void loadTodayHot();
              }
            } else {
              const filtered: TenderNoticeItem[] = Array.isArray(data.filtered) ? data.filtered : [];
              const effThreshold = Number(data.threshold ?? threshold ?? aiMatchThreshold);
              const totalEval = Number(data.total_evaluated ?? data.total ?? filtered.length);
              const previewTitle = `任务「${taskName}」AI 挑标结果（阈值 ${Math.round(effThreshold * 100)}%，命中 ${filtered.length} 条）`;
              patchNewsSnapshot({
                runningTaskId: '',
                taskActionLabel: '',
                taskPreviewTitle: previewTitle,
                taskPreviewTaskId: monitorTaskId,
                taskPreviewItems: filtered,
              });
              if (mountedRef.current) {
                setTaskPreviewTitle(previewTitle);
                setTaskPreviewTaskId(monitorTaskId);
                setTaskPreviewItems(filtered);
                showToastUnlessTabVisible(
                  'tasks',
                  `任务「${taskName}」AI 挑标完成：评估 ${totalEval} 条，命中 ${filtered.length} 条高匹配商机`,
                );
                void loadNotices();
              }
            }
            return;
          }

          patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
          if (bg.status === 'cancelled') {
            showToast(
              taskType === 'news_task_run'
                ? `已取消任务「${taskName}」的更新（已完成站点数据已保存）`
                : `已取消任务「${taskName}」的 AI 挑标`,
              'info',
            );
            if (taskType === 'news_task_run') {
              void loadTasks();
              void loadNotices({ page: 1 });
              void refreshUnfilteredLibraryTotal();
              void loadTodayHot();
            }
          } else {
            setError(
              bg.error ||
                (taskType === 'news_task_run'
                  ? `更新任务「${taskName}」失败`
                  : getLlmFailureFallback(`任务「${taskName}」AI 挑标`)),
            );
          }
        },
        onFatalError: (reason, message) => {
          if (reason === 'not_found') {
            useTaskStore.getState().markTaskConsumed(taskId);
          }
          clearMonitorRowState();
          if (reason !== 'not_found') {
            setError(message);
          }
        },
      });
    },
    [
      aiMatchThreshold,
      getLlmFailureFallback,
      loadNotices,
      loadTasks,
      loadTodayHot,
      patchNewsSnapshot,
      refreshUnfilteredLibraryTotal,
      removeMonitorTaskProgress,
      showToast,
      showToastUnlessTabVisible,
      upsertMonitorTaskProgress,
    ],
  );

  const handleCancelMonitorTask = async (monitorTaskId: string) => {
    const cancelKey = `monitor:${monitorTaskId}`;
    if (cancellingTaskMap[cancelKey]) return;
    const snap = useTaskStore
      .getState()
      .getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY);
    const entry =
      monitorTaskProgressMap[monitorTaskId] || snap?.monitorTaskProgressMap?.[monitorTaskId];
    setTaskCancelling(cancelKey, true);
    try {
      let alreadyEnded = false;
      if (entry?.taskId) {
        try {
          const cancelRes = await tasksApi.cancel(entry.taskId);
          alreadyEnded = cancelRes.data?.cancelled === false;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status !== 404) {
            setError(getApiErrorMessage(e, `取消任务「${entry.taskName || '监控任务'}」失败`));
            return;
          }
          alreadyEnded = true;
        }
        useTaskStore.getState().markTaskConsumed(entry.taskId);
      }
      monitorTaskPollTokensRef.current[monitorTaskId] =
        (monitorTaskPollTokensRef.current[monitorTaskId] || 0) + 1;
      removeMonitorTaskProgress(monitorTaskId);
      setRunningTaskId((prev) => (prev === monitorTaskId ? '' : prev));
      setTaskActionLabel('');
      patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
      if (entry?.taskType === 'news_semantic_filter') {
        showToast(
          alreadyEnded
            ? `任务「${entry.taskName}」的 AI 挑标已结束`
            : `已取消任务「${entry.taskName}」的 AI 挑标`,
          'info',
        );
      } else {
        showToast(
          alreadyEnded
            ? `任务「${entry?.taskName || '监控任务'}」的更新已结束`
            : `已取消任务「${entry?.taskName || '监控任务'}」的更新（已完成站点数据已保存）`,
          'info',
        );
        void loadTasks();
        void loadNotices({ page: 1 });
        void refreshUnfilteredLibraryTotal();
        void loadTodayHot();
      }
    } finally {
      setTaskCancelling(cancelKey, false);
    }
  };

  const restoreAsyncNewsTasks = useCallback(async () => {
    try {
      const res = await tasksApi.list({
        task_types: [
          'news_crawl',
          'news_ai_pick',
          'news_to_project',
          'news_task_run',
          'news_semantic_filter',
          'news_refresh_hot',
        ],
        projectless_only: true,
      });
      if (!mountedRef.current) return;
      const snap = useTaskStore
        .getState()
        .getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY);

      const activeTasks = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
      const latestByType = res.data?.latest_by_type || {};

      // 1. 恢复 news_crawl 后台采集任务
      const activeCrawl = activeTasks.find((t) => t.task_type === 'news_crawl');
      if (activeCrawl && activeCrawl.task_id) {
        const meta = (activeCrawl.meta || {}) as Record<string, unknown>;
        const label = snap?.crawlTargetLabel || '全网招采平台查找';
        const kw = snap?.crawlUsedKeywords ?? (typeof meta.keywords === 'string' ? meta.keywords : '');
        const region = snap?.crawlUsedRegion ?? '';
        const targetKey = snap?.crawlingTarget || '__bg_crawl__';
        const progress = buildCrawlProgressFromTask(activeCrawl, label);
        setCrawlTaskId(activeCrawl.task_id);
        setCrawlingTarget(targetKey);
        setCrawlProgress(progress);
        patchNewsSnapshot({
          crawlTaskId: activeCrawl.task_id,
          crawlingTarget: targetKey,
          crawlTargetLabel: label,
          crawlUsedKeywords: kw,
          crawlUsedRegion: region,
          crawlProgress: progress,
        });
        void pollCrawlTask(activeCrawl.task_id, label, kw, region);
      } else {
        const latestCrawl = latestByType.news_crawl;
        if (latestCrawl && latestCrawl.task_id && !useTaskStore.getState().isTaskConsumed(latestCrawl.task_id)) {
          const label = snap?.crawlTargetLabel || '全网招采平台查找';
          const meta = (latestCrawl.meta || {}) as Record<string, unknown>;
          const kw = snap?.crawlUsedKeywords ?? (typeof meta.keywords === 'string' ? meta.keywords : '');
          const region = snap?.crawlUsedRegion ?? '';

          if (latestCrawl.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestCrawl.task_id);
              if (!mountedRef.current) return;
              setCrawlTaskId(null);
              setCrawlingTarget('');
              setCrawlProgress(null);
              const reportData = (fullRes.data?.result || {}) as DirectCrawlResponse;
              if (reportData && typeof reportData === 'object' && Object.keys(reportData).length > 0) {
                const nextReport: CrawlReportState = {
                  targetLabel: label,
                  usedKeywords: kw,
                  usedRegion: region,
                  data: reportData,
                };
                setCrawlReport(nextReport);
                patchNewsSnapshot({
                  crawlTaskId: null,
                  crawlingTarget: '',
                  crawlProgress: null,
                  crawlReport: nextReport,
                });
                const savedCount = reportData.saved_count ?? 0;
                showToastUnlessTabVisible('crawler', `后台查找「${label}」已完成，新增入库 ${savedCount} 条`);
                void loadCatalog();
                void loadNotices({ page: 1 });
                void refreshUnfilteredLibraryTotal();
              } else {
                patchNewsSnapshot({ crawlTaskId: null, crawlingTarget: '', crawlProgress: null });
              }
              useTaskStore.getState().markTaskConsumed(latestCrawl.task_id);
            } catch (e) {
              const status = (e as { response?: { status?: number } })?.response?.status;
              if (status === 404 && mountedRef.current) {
                setCrawlTaskId(null);
                setCrawlingTarget('');
                setCrawlProgress(null);
                patchNewsSnapshot({ crawlTaskId: null, crawlingTarget: '', crawlProgress: null });
                useTaskStore.getState().markTaskConsumed(latestCrawl.task_id);
              }
            }
          } else {
            setCrawlTaskId(null);
            setCrawlingTarget('');
            setCrawlProgress(null);
            if (latestCrawl.status === 'failed' && latestCrawl.error) {
              setError(latestCrawl.error);
            }
            patchNewsSnapshot({ crawlTaskId: null, crawlingTarget: '', crawlProgress: null });
            useTaskStore.getState().markTaskConsumed(latestCrawl.task_id);
          }
        } else if (snap?.crawlTaskId || snap?.crawlProgress || snap?.crawlingTarget) {
          setCrawlTaskId(null);
          setCrawlingTarget('');
          setCrawlProgress(null);
          patchNewsSnapshot({ crawlTaskId: null, crawlingTarget: '', crawlProgress: null });
        }
      }

      if (!mountedRef.current) return;

      // 2. 恢复 news_ai_pick 后台 AI 挑标任务
      const activeAiPick = activeTasks.find((t) => t.task_type === 'news_ai_pick');
      if (activeAiPick && activeAiPick.task_id) {
        const nextProgress: AiPickProgressState = {
          taskId: activeAiPick.task_id,
          progress: Math.max(0.05, Math.min(0.99, activeAiPick.progress || 0.1)),
          message: activeAiPick.progress_message || '正在使用 AI 逐条评估标讯...',
          elapsedSeconds: Math.max(0, Math.round(activeAiPick.elapsed_seconds || 0)),
        };
        setAiPickLoading(true);
        setAiPickProgress(nextProgress);
        setShowAiPickPanel(true);
        patchNewsSnapshot({
          aiPickLoading: true,
          aiPickTaskId: activeAiPick.task_id,
          aiPickProgress: nextProgress,
          showAiPickPanel: true,
        });
        void pollAiPickTask(activeAiPick.task_id);
      } else {
        const latestAiPick = latestByType.news_ai_pick;
        if (latestAiPick && latestAiPick.task_id && !useTaskStore.getState().isTaskConsumed(latestAiPick.task_id)) {
          if (latestAiPick.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestAiPick.task_id);
              if (!mountedRef.current) return;
              setAiPickLoading(false);
              setAiPickProgress(null);
              const resultData = (fullRes.data?.result || {}) as ExtendedNoticeAIPickResponse;
              if (resultData && resultData.success !== false) {
                setAiPickResult(resultData);
                setShowAiPickPanel(true);
                patchNewsSnapshot({
                  aiPickLoading: false,
                  aiPickTaskId: null,
                  aiPickProgress: null,
                  aiPickResult: resultData,
                  showAiPickPanel: true,
                });
                const matched = resultData.matched_count ?? (resultData.items?.length || 0);
                const scanned = resultData.scanned_count ?? 0;
                const failedBatches = resultData.failed_batches ?? 0;
                const warningText = resultData.warnings?.length ? resultData.warnings.join('；') : '';
                if (failedBatches > 0 || warningText) {
                  showToast(
                    `后台 AI 挑标完成（部分批次失败）：评估 ${scanned} 条，命中 ${matched} 条。${warningText || `有 ${failedBatches} 个批次评分失败`}`,
                    'warning',
                  );
                } else {
                  showToastUnlessTabVisible('notices', `后台 AI 挑标已完成：评估 ${scanned} 条，命中 ${matched} 条高匹配商机`);
                }
                void loadNotices();
              } else {
                setError(resultData?.error || latestAiPick.error || getLlmFailureFallback('AI 挑标'));
                patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
              }
              useTaskStore.getState().markTaskConsumed(latestAiPick.task_id);
            } catch (e) {
              const status = (e as { response?: { status?: number } })?.response?.status;
              if (status === 404 && mountedRef.current) {
                setAiPickLoading(false);
                setAiPickProgress(null);
                patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
                useTaskStore.getState().markTaskConsumed(latestAiPick.task_id);
              }
            }
          } else {
            setAiPickLoading(false);
            setAiPickProgress(null);
            if (latestAiPick.status === 'failed') {
              setError(latestAiPick.error || getLlmFailureFallback('AI 挑标'));
            }
            patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
            useTaskStore.getState().markTaskConsumed(latestAiPick.task_id);
          }
        } else if (snap?.aiPickLoading || snap?.aiPickTaskId || snap?.aiPickProgress) {
          setAiPickLoading(false);
          setAiPickProgress(null);
          patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
        }
      }

      if (!mountedRef.current) return;

      // 3. 恢复 news_to_project 后台一键立项任务
      const activeConvert = activeTasks.find((t) => t.task_type === 'news_to_project');
      if (activeConvert && activeConvert.task_id) {
        const meta = (activeConvert.meta || {}) as Record<string, unknown>;
        const noticeId = typeof meta.notice_id === 'string' ? meta.notice_id : '';
        const noticeTitle = typeof meta.title === 'string' ? meta.title : '招标项目立项';
        const nextProgress: ConvertProgressState = {
          taskId: activeConvert.task_id,
          noticeId,
          title: noticeTitle,
          progress: Math.max(0.05, Math.min(0.99, activeConvert.progress || 0.1)),
          message: activeConvert.progress_message || '正在立项并拉取公开附件...',
          elapsedSeconds: Math.max(0, Math.round(activeConvert.elapsed_seconds || 0)),
        };
        setConvertingId(noticeId || '__bg_convert__');
        setConvertProgress(nextProgress);
        patchNewsSnapshot({
          convertingNoticeId: noticeId || '__bg_convert__',
          convertTaskId: activeConvert.task_id,
          convertProgress: nextProgress,
        });
        void pollConvertToProjectTask(activeConvert.task_id, noticeId, noticeTitle, false);
      } else {
        const latestConvert = latestByType.news_to_project;
        if (latestConvert && latestConvert.task_id && !useTaskStore.getState().isTaskConsumed(latestConvert.task_id)) {
          if (latestConvert.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestConvert.task_id);
              if (!mountedRef.current) return;
              setConvertingId(null);
              setConvertProgress(null);
              const resultData = (fullRes.data?.result || {}) as {
                success?: boolean;
                project_id?: string;
                name?: string;
                status?: string;
                created_at?: string;
                workflow?: import('../services/api').ProjectWorkflow;
                warnings?: string[];
                already_exists?: boolean;
              };
              if (resultData?.success && resultData.project_id) {
                const meta = (latestConvert.meta || {}) as Record<string, unknown>;
                const projName = resultData.name || (typeof meta.title === 'string' ? meta.title : '新投标项目');
                const warnings = Array.isArray(resultData.warnings)
                  ? resultData.warnings.filter(Boolean)
                  : [];
                useAppStore.getState().upsertProject({
                  id: resultData.project_id,
                  name: projName,
                  status: resultData.status || 'interpreting',
                  created_at: resultData.created_at || new Date().toISOString(),
                  workflow: resultData.workflow,
                });
                void useAppStore.getState().refreshProjects().catch(() => undefined);
                const banner: CompletedConvertProjectState = {
                  projectId: resultData.project_id,
                  name: projName,
                  warnings,
                  alreadyExists: Boolean(resultData.already_exists),
                };
                setCompletedConvertProject(banner);
                patchNewsSnapshot({
                  convertingNoticeId: null,
                  convertTaskId: null,
                  convertProgress: null,
                  completedConvertProject: banner,
                });
              } else {
                patchNewsSnapshot({ convertingNoticeId: null, convertTaskId: null, convertProgress: null });
              }
              useTaskStore.getState().markTaskConsumed(latestConvert.task_id);
            } catch (e) {
              const status = (e as { response?: { status?: number } })?.response?.status;
              if (status === 404 && mountedRef.current) {
                setConvertingId(null);
                setConvertProgress(null);
                patchNewsSnapshot({ convertingNoticeId: null, convertTaskId: null, convertProgress: null });
                useTaskStore.getState().markTaskConsumed(latestConvert.task_id);
              }
            }
          } else {
            setConvertingId(null);
            setConvertProgress(null);
            if (latestConvert.status === 'failed' && latestConvert.error) {
              setError(latestConvert.error);
            }
            patchNewsSnapshot({ convertingNoticeId: null, convertTaskId: null, convertProgress: null });
            useTaskStore.getState().markTaskConsumed(latestConvert.task_id);
          }
        } else if (snap?.convertingNoticeId || snap?.convertTaskId || snap?.convertProgress) {
          setConvertingId(null);
          setConvertProgress(null);
          patchNewsSnapshot({ convertingNoticeId: null, convertTaskId: null, convertProgress: null });
        }
      }

      if (!mountedRef.current) return;

      // 4. 恢复 news_refresh_hot 后台今日热点刷新任务
      const activeHotRefresh = activeTasks.find((t) => t.task_type === 'news_refresh_hot');
      if (activeHotRefresh && activeHotRefresh.task_id) {
        const nextProgress: HotRefreshProgressState = {
          taskId: activeHotRefresh.task_id,
          progress: Math.max(0.05, Math.min(0.99, activeHotRefresh.progress || 0.1)),
          message: activeHotRefresh.progress_message || '正在刷新今日热点源...',
          elapsedSeconds: Math.max(0, Math.round(activeHotRefresh.elapsed_seconds || 0)),
        };
        setHotRefreshing(true);
        setHotRefreshProgress(nextProgress);
        patchNewsSnapshot({
          hotRefreshing: true,
          hotRefreshTaskId: activeHotRefresh.task_id,
          hotRefreshProgress: nextProgress,
        });
        void pollHotRefreshTask(activeHotRefresh.task_id);
      } else {
        const latestHotRefresh = latestByType.news_refresh_hot;
        if (
          latestHotRefresh &&
          latestHotRefresh.task_id &&
          !useTaskStore.getState().isTaskConsumed(latestHotRefresh.task_id)
        ) {
          if (latestHotRefresh.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestHotRefresh.task_id);
              if (!mountedRef.current) return;
              setHotRefreshing(false);
              setHotRefreshProgress(null);
              patchNewsSnapshot({
                hotRefreshing: false,
                hotRefreshTaskId: null,
                hotRefreshProgress: null,
              });
              const resultData = (fullRes.data?.result || {}) as {
                success?: boolean;
                message?: string;
              };
              if (resultData.success === false) {
                setError(resultData.message || '刷新今日热点失败');
              } else {
                void loadTodayHot();
                void loadNotices();
                void loadTasks();
                showToast(resultData.message || '后台今日热点/商机刷新已完成');
              }
              useTaskStore.getState().markTaskConsumed(latestHotRefresh.task_id);
            } catch (e) {
              const status = (e as { response?: { status?: number } })?.response?.status;
              if (status === 404 && mountedRef.current) {
                setHotRefreshing(false);
                setHotRefreshProgress(null);
                patchNewsSnapshot({
                  hotRefreshing: false,
                  hotRefreshTaskId: null,
                  hotRefreshProgress: null,
                });
                useTaskStore.getState().markTaskConsumed(latestHotRefresh.task_id);
              }
            }
          } else {
            setHotRefreshing(false);
            setHotRefreshProgress(null);
            patchNewsSnapshot({
              hotRefreshing: false,
              hotRefreshTaskId: null,
              hotRefreshProgress: null,
            });
            if (latestHotRefresh.status === 'failed') {
              setError(latestHotRefresh.error || '刷新今日热点失败');
            }
            useTaskStore.getState().markTaskConsumed(latestHotRefresh.task_id);
          }
        } else if (snap?.hotRefreshTaskId && !useTaskStore.getState().isTaskConsumed(snap.hotRefreshTaskId)) {
          // 共享热点刷新任务 owner_id=None，普通成员在 tasksApi.list 中不可见，通过单任务 tasksApi.get 探活兜底
          const probeTaskId = snap.hotRefreshTaskId;
          try {
            const probeRes = await tasksApi.get(probeTaskId);
            if (!mountedRef.current) return;
            const probed = probeRes.data;
            if (probed.status === 'pending' || probed.status === 'running') {
              const nextProgress: HotRefreshProgressState = {
                taskId: probeTaskId,
                progress: Math.max(0.05, Math.min(0.99, probed.progress || 0.1)),
                message: probed.progress_message || '正在刷新今日热点源...',
                elapsedSeconds: Math.max(0, Math.round(probed.elapsed_seconds || 0)),
              };
              setHotRefreshing(true);
              setHotRefreshProgress(nextProgress);
              patchNewsSnapshot({
                hotRefreshing: true,
                hotRefreshTaskId: probeTaskId,
                hotRefreshProgress: nextProgress,
              });
              void pollHotRefreshTask(probeTaskId);
            } else {
              useTaskStore.getState().markTaskConsumed(probeTaskId);
              setHotRefreshing(false);
              setHotRefreshProgress(null);
              patchNewsSnapshot({
                hotRefreshing: false,
                hotRefreshTaskId: null,
                hotRefreshProgress: null,
              });
              if (probed.status === 'completed') {
                const resultData = (probed.result || {}) as {
                  success?: boolean;
                  message?: string;
                };
                if (resultData.success === false) {
                  setError(resultData.message || '刷新今日热点失败');
                } else {
                  void loadTodayHot();
                  void loadNotices();
                  void refreshUnfilteredLibraryTotal();
                  void loadTasks();
                  showToast(resultData.message || '后台今日热点/商机刷新已完成');
                }
              } else if (probed.status === 'failed') {
                setError(probed.error || '刷新今日热点失败');
              } else if (probed.status === 'cancelled') {
                void loadTodayHot();
                void loadNotices();
                void refreshUnfilteredLibraryTotal();
              }
            }
          } catch (e) {
            const status = (e as { response?: { status?: number } })?.response?.status;
            if (mountedRef.current) {
              setHotRefreshing(false);
              setHotRefreshProgress(null);
              patchNewsSnapshot({
                hotRefreshing: false,
                hotRefreshTaskId: null,
                hotRefreshProgress: null,
              });
              if (status === 404 || status === 401 || status === 403) {
                useTaskStore.getState().markTaskConsumed(probeTaskId);
              }
            }
          }
        } else if (snap?.hotRefreshing || snap?.hotRefreshTaskId || snap?.hotRefreshProgress) {
          setHotRefreshing(false);
          setHotRefreshProgress(null);
          patchNewsSnapshot({
            hotRefreshing: false,
            hotRefreshTaskId: null,
            hotRefreshProgress: null,
          });
        }
      }

      if (!mountedRef.current) return;

      // 5 & 6. 恢复 news_task_run / news_semantic_filter 监控任务后台执行与多任务终态消费
      const activeMonitorTasks = activeTasks.filter(
        (t) => t.task_type === 'news_task_run' || t.task_type === 'news_semantic_filter',
      );
      const activeMonitorIds = new Set<string>();
      const activeMonitorBgTaskIds = new Set<string>();
      for (const bg of activeMonitorTasks) {
        if (!bg.task_id) continue;
        activeMonitorBgTaskIds.add(bg.task_id);
        const meta = (bg.meta || {}) as Record<string, unknown>;
        const monitorTaskId = typeof meta.monitor_task_id === 'string' ? meta.monitor_task_id : '';
        if (!monitorTaskId) continue;
        activeMonitorIds.add(monitorTaskId);
        const taskType = bg.task_type as 'news_task_run' | 'news_semantic_filter';
        const taskName =
          typeof meta.task_name === 'string' && meta.task_name.trim()
            ? meta.task_name.trim()
            : '监控任务';
        const threshold = typeof meta.threshold === 'number' ? meta.threshold : undefined;
        const nextProgress: MonitorTaskProgressState = {
          taskId: bg.task_id,
          monitorTaskId,
          taskType,
          taskName,
          progress: Math.max(0.05, Math.min(0.99, bg.progress || 0.1)),
          message:
            bg.progress_message ||
            (taskType === 'news_task_run'
              ? `正在更新任务「${taskName}」...`
              : `正在对任务「${taskName}」执行 AI 挑标...`),
          elapsedSeconds: Math.max(0, Math.round(bg.elapsed_seconds || 0)),
          threshold,
        };
        upsertMonitorTaskProgress(nextProgress);
        void pollMonitorBgTask({
          taskId: bg.task_id,
          monitorTaskId,
          taskType,
          taskName,
          threshold,
        });
      }

      // 先收集 snap.monitorTaskProgressMap 中所有已脱离活跃态且未消费的 taskId，再与 latest_by_type 去重合并，
      // 确保多监控任务并发时前序失败任务报错不被后完成的成功任务吞没。
      interface TerminalMonitorCandidate {
        taskId: string;
        monitorTaskId: string;
        taskType: 'news_task_run' | 'news_semantic_filter';
        taskName: string;
        threshold?: number;
        knownStatus?: string;
        knownError?: string | null;
      }

      const terminalCandidateMap = new Map<string, TerminalMonitorCandidate>();
      const snapMonitorMap = snap?.monitorTaskProgressMap || {};
      for (const [staleMid, entry] of Object.entries(snapMonitorMap)) {
        if (activeMonitorIds.has(staleMid)) continue;
        const entryTaskId = entry?.taskId?.trim() || '';
        if (
          !entryTaskId ||
          activeMonitorBgTaskIds.has(entryTaskId) ||
          useTaskStore.getState().isTaskConsumed(entryTaskId)
        ) {
          removeMonitorTaskProgress(staleMid);
          continue;
        }
        terminalCandidateMap.set(entryTaskId, {
          taskId: entryTaskId,
          monitorTaskId: staleMid,
          taskType:
            entry.taskType === 'news_semantic_filter' ? 'news_semantic_filter' : 'news_task_run',
          taskName: entry.taskName?.trim() || '监控任务',
          threshold: entry.threshold,
        });
      }

      for (const tType of ['news_task_run', 'news_semantic_filter'] as const) {
        const latestMon = latestByType[tType];
        if (
          !latestMon ||
          !latestMon.task_id ||
          activeMonitorBgTaskIds.has(latestMon.task_id) ||
          useTaskStore.getState().isTaskConsumed(latestMon.task_id)
        ) {
          continue;
        }
        const meta = (latestMon.meta || {}) as Record<string, unknown>;
        const monitorTaskId = typeof meta.monitor_task_id === 'string' ? meta.monitor_task_id : '';
        if (monitorTaskId && activeMonitorIds.has(monitorTaskId)) {
          continue;
        }
        const taskName =
          typeof meta.task_name === 'string' && meta.task_name.trim()
            ? meta.task_name.trim()
            : '监控任务';
        const threshold = typeof meta.threshold === 'number' ? meta.threshold : undefined;
        const prevCand = terminalCandidateMap.get(latestMon.task_id);
        terminalCandidateMap.set(latestMon.task_id, {
          taskId: latestMon.task_id,
          monitorTaskId: monitorTaskId || prevCand?.monitorTaskId || '',
          taskType: tType,
          taskName: taskName !== '监控任务' ? taskName : prevCand?.taskName || '监控任务',
          threshold: threshold ?? prevCand?.threshold,
          knownStatus: latestMon.status,
          knownError: latestMon.error ?? null,
        });
      }

      if (activeMonitorIds.size === 0 && (snap?.runningTaskId || snap?.taskActionLabel)) {
        setRunningTaskId('');
        setTaskActionLabel('');
        patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
      }

      const monitorFailedErrors: string[] = [];
      const monitorCompletedSummaries: string[] = [];

      for (const cand of terminalCandidateMap.values()) {
        if (!mountedRef.current) return;

        if (cand.knownStatus === 'failed' || cand.knownStatus === 'cancelled') {
          if (cand.knownStatus === 'failed') {
            monitorFailedErrors.push(
              cand.knownError ||
                (cand.taskType === 'news_task_run'
                  ? `后台执行任务「${cand.taskName}」失败`
                  : `后台任务「${cand.taskName}」AI 语义过滤失败`),
            );
          }
          if (cand.monitorTaskId) {
            removeMonitorTaskProgress(cand.monitorTaskId);
          }
          useTaskStore.getState().markTaskConsumed(cand.taskId);
          continue;
        }

        try {
          const fullRes = await tasksApi.get(cand.taskId);
          if (!mountedRef.current) return;
          const bg = fullRes.data;
          const bgMeta = (bg.meta || {}) as Record<string, unknown>;
          const monitorTaskId =
            cand.monitorTaskId ||
            (typeof bgMeta.monitor_task_id === 'string' ? bgMeta.monitor_task_id : '');
          const taskName =
            typeof bgMeta.task_name === 'string' && bgMeta.task_name.trim()
              ? bgMeta.task_name.trim()
              : cand.taskName;
          const taskType: 'news_task_run' | 'news_semantic_filter' =
            bg.task_type === 'news_semantic_filter'
              ? 'news_semantic_filter'
              : bg.task_type === 'news_task_run'
                ? 'news_task_run'
                : cand.taskType;
          const threshold =
            typeof bgMeta.threshold === 'number' ? bgMeta.threshold : cand.threshold;

          if (bg.status === 'pending' || bg.status === 'running') {
            if (monitorTaskId) {
              const nextProgress: MonitorTaskProgressState = {
                taskId: cand.taskId,
                monitorTaskId,
                taskType,
                taskName,
                progress: Math.max(0.05, Math.min(0.99, bg.progress || 0.1)),
                message:
                  bg.progress_message ||
                  (taskType === 'news_task_run'
                    ? `正在更新任务「${taskName}」...`
                    : `正在对任务「${taskName}」执行 AI 挑标...`),
                elapsedSeconds: Math.max(0, Math.round(bg.elapsed_seconds || 0)),
                threshold,
              };
              upsertMonitorTaskProgress(nextProgress);
              void pollMonitorBgTask({
                taskId: cand.taskId,
                monitorTaskId,
                taskType,
                taskName,
                threshold,
              });
            }
            continue;
          }

          if (bg.status === 'completed') {
            const resultObj = (bg.result || {}) as {
              success?: boolean;
              data?: Record<string, any>;
              error?: string;
            };
            if (resultObj.success === false) {
              monitorFailedErrors.push(
                resultObj.error ||
                  (taskType === 'news_task_run'
                    ? `后台执行任务「${taskName}」失败`
                    : `后台任务「${taskName}」AI 挑标失败`),
              );
            } else {
              const data = (resultObj.data || {}) as Record<string, any>;
              if (taskType === 'news_task_run') {
                const saved = Number(data.saved_count ?? 0);
                const crawled = Number(data.total_crawled ?? 0);
                let items: TenderNoticeItem[] = Array.isArray(data.results) ? data.results : [];
                if (monitorTaskId) {
                  try {
                    const listRes = await newsApi.listResults(monitorTaskId);
                    if (!mountedRef.current) return;
                    if (Array.isArray(listRes.data?.results)) {
                      items = listRes.data.results;
                    }
                  } catch {
                    // 忽略列表兜底异常
                  }
                }
                if (!mountedRef.current) return;
                const previewTitle = `任务「${taskName}」最新更新结果`;
                setTaskPreviewTitle(previewTitle);
                setTaskPreviewTaskId(monitorTaskId);
                setTaskPreviewItems(items);
                patchNewsSnapshot({
                  taskPreviewTitle: previewTitle,
                  taskPreviewTaskId: monitorTaskId,
                  taskPreviewItems: items,
                });
                monitorCompletedSummaries.push(
                  `后台监控任务「${taskName}」已更新：扫描 ${crawled} 条，新增入库 ${saved} 条`,
                );
                void loadTasks();
                void loadNotices({ page: 1 });
                void refreshUnfilteredLibraryTotal();
                void loadTodayHot();
              } else {
                const filtered: TenderNoticeItem[] = Array.isArray(data.filtered) ? data.filtered : [];
                const effThreshold = Number(data.threshold ?? threshold ?? aiMatchThreshold);
                const totalEval = Number(data.total_evaluated ?? data.total ?? filtered.length);
                const previewTitle = `任务「${taskName}」AI 挑标结果（阈值 ${Math.round(effThreshold * 100)}%，命中 ${filtered.length} 条）`;
                setTaskPreviewTitle(previewTitle);
                setTaskPreviewTaskId(monitorTaskId);
                setTaskPreviewItems(filtered);
                patchNewsSnapshot({
                  taskPreviewTitle: previewTitle,
                  taskPreviewTaskId: monitorTaskId,
                  taskPreviewItems: filtered,
                });
                monitorCompletedSummaries.push(
                  `后台任务「${taskName}」AI 挑标已完成：评估 ${totalEval} 条，命中 ${filtered.length} 条高匹配商机`,
                );
                void loadNotices();
              }
            }
          } else if (bg.status === 'failed') {
            monitorFailedErrors.push(
              bg.error ||
                (taskType === 'news_task_run'
                  ? `后台更新任务「${taskName}」失败`
                  : getLlmFailureFallback(`后台任务「${taskName}」AI 挑标`)),
            );
          }

          if (monitorTaskId) {
            removeMonitorTaskProgress(monitorTaskId);
          }
          useTaskStore.getState().markTaskConsumed(cand.taskId);
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if ((status === 404 || status === 401 || status === 403) && mountedRef.current) {
            if (cand.monitorTaskId) {
              removeMonitorTaskProgress(cand.monitorTaskId);
            }
            useTaskStore.getState().markTaskConsumed(cand.taskId);
          }
          // 瞬断异常保留未消费状态，下次挂载时继续拉取终态
        }
      }

      if (mountedRef.current) {
        if (monitorFailedErrors.length > 0) {
          setError(monitorFailedErrors.join('；'));
        }
        if (monitorCompletedSummaries.length > 0) {
          showToastUnlessTabVisible('tasks', monitorCompletedSummaries.join('；'));
        }
      }
    } catch {
      // 忽略任务列表探测异常
    }
  }, [
    aiMatchThreshold,
    getLlmFailureFallback,
    loadCatalog,
    loadNotices,
    loadTasks,
    loadTodayHot,
    patchNewsSnapshot,
    pollAiPickTask,
    pollConvertToProjectTask,
    pollCrawlTask,
    pollHotRefreshTask,
    pollMonitorBgTask,
    refreshUnfilteredLibraryTotal,
    removeMonitorTaskProgress,
    setShowAiPickPanel,
    showToast,
    showToastUnlessTabVisible,
    upsertMonitorTaskProgress,
  ]);

  const loadNoticesRef = useRef(loadNotices);
  useEffect(() => {
    loadNoticesRef.current = loadNotices;
  }, [loadNotices]);

  const loadTodayHotRef = useRef(loadTodayHot);
  useEffect(() => {
    loadTodayHotRef.current = loadTodayHot;
  }, [loadTodayHot]);

  useEffect(() => {
    void loadCatalog();
    void loadTasks();
    void loadSchedulerStatus();
    void loadNotices({ page: 1 });
    void restoreAsyncNewsTasks();
    return () => {
      // 切走 Tab 仅停止本页轮询，绝不 abort 或取消后台任务
      crawlPollTokenRef.current += 1;
      aiPickPollTokenRef.current += 1;
      convertPollTokenRef.current += 1;
      hotRefreshPollTokenRef.current += 1;
      for (const mid of Object.keys(monitorTaskPollTokensRef.current)) {
        monitorTaskPollTokensRef.current[mid] = (monitorTaskPollTokensRef.current[mid] || 0) + 1;
      }
    };
    // 仅在首次挂载时拉取基础目录、任务、调度状态、首页标讯并恢复后台任务进度
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 每 60s 轻量检查自动监控状态与监控任务更新（通过 ref 调用最新回调，避免随筛选条件频繁销毁重建）
  useEffect(() => {
    const timer = window.setInterval(async () => {
      if (!mountedRef.current) return;
      try {
        const [schedRes, tasksRes] = await Promise.all([
          newsApi.getSchedulerStatus(),
          newsApi.listTasks(),
        ]);
        if (!mountedRef.current) return;
        setSchedulerStatus(schedRes.data);
        const latestTasks = tasksRes.data.tasks || [];
        setTasks(latestTasks);
        setTasksError('');
        setTasksLoaded(true);

        if (!taskPollBootedRef.current) {
          const snapshot = new Map<string, string>();
          for (const t of latestTasks) {
            if (t.last_run_at) snapshot.set(t.id, t.last_run_at);
          }
          prevTaskRunMapRef.current = snapshot;
          taskPollBootedRef.current = true;
          return;
        }

        const updatedTasks: MonitorTaskItem[] = [];
        for (const t of latestTasks) {
          const prevRun = prevTaskRunMapRef.current.get(t.id);
          if (t.last_run_at && t.last_run_at !== prevRun) {
            updatedTasks.push(t);
            prevTaskRunMapRef.current.set(t.id, t.last_run_at);
          }
        }

        if (updatedTasks.length > 0) {
          const probeRes = await newsApi.searchNotices({ page: 1, page_size: 5 });
          if (!mountedRef.current) return;
          const nextTotal = probeRes.data.total || 0;
          const prevTotal = prevTotalCountRef.current;
          prevTotalCountRef.current = nextTotal;
          setLibraryTotalCount(nextTotal);
          if (prevTotal !== null && nextTotal > prevTotal) {
            const added = nextTotal - prevTotal;
            const firstTitle = probeRes.data.items?.[0]?.title || '';
            const taskNames = updatedTasks.map((t) => t.name).slice(0, 2).join('、');
            void showDesktopNotification(
              `发现 ${added} 条新招投标商机`,
              firstTitle ? `监控任务「${taskNames}」命中：${firstTitle}` : `监控任务「${taskNames}」自动监控新增 ${added} 条标讯`,
            );
            void loadNoticesRef.current();
            void loadTodayHotRef.current();
          }
        }
      } catch {
        // 静默忽略轮询网络抖动
      }
    }, 60000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    void loadTodayHot(hotCategory);
  }, [hotCategory, loadTodayHot]);

  // 衍生数据
  const spanOptions = useMemo(() => {
    if (catalog?.spans && catalog.spans.length > 0) {
      return catalog.spans;
    }
    return FALLBACK_SPANS;
  }, [catalog]);

  const sourceMap = useMemo(() => {
    const map = new Map<string, TenderSourceSpec>();
    for (const s of catalog?.sources || []) {
      map.set(s.id, s);
    }
    return map;
  }, [catalog]);

  const regionList = useMemo<TenderRegionSpec[]>(() => {
    if (catalog?.regions && catalog.regions.length > 0) {
      return catalog.regions;
    }
    const grouped = new Map<string, TenderSourceSpec[]>();
    for (const s of catalog?.sources || []) {
      const reg = s.region || '全国';
      const arr = grouped.get(reg) || [];
      arr.push(s);
      grouped.set(reg, arr);
    }
    return Array.from(grouped.entries()).map(([region, list]) => ({
      region,
      source_ids: list.map((s) => s.id),
      source_count: list.length,
      searchable_count: list.filter((s) => s.supports_keyword_search).length,
    }));
  }, [catalog]);

  const searchableSourceCount = useMemo(() => {
    return (catalog?.sources || []).filter((s) => s.supports_keyword_search).length;
  }, [catalog]);

  const openBreakerCount = useMemo(() => {
    return (catalog?.sources || []).filter((s) => s.breaker?.circuit_open).length;
  }, [catalog]);

  const totalPages = Math.max(1, Math.ceil(noticesTotal / searchPageSize));

  // ========== 标讯详情抽屉操作 ==========
  const openNoticeDrawer = async (item: Partial<TenderNoticeItem> & { id?: string; title: string; url: string }) => {
    const seq = ++drawerReqSeqRef.current;
    setDrawerError('');
    setIsEditingNotice(false);
    const placeholder: TenderNoticeItem = {
      id: item.id || '',
      task_id: item.task_id || '',
      content_id: item.content_id || '',
      title: item.title,
      url: item.url,
      source: item.source || '',
      source_id: item.source_id || 'custom',
      biz_net: item.biz_net || '',
      industry: item.industry || '',
      notice_type: item.notice_type || '招标公告',
      area: item.area || '全国',
      pub_date: item.pub_date || '',
      project_code: item.project_code ?? null,
      budget: item.budget ?? null,
      budget_label: item.budget_label ?? null,
      tender_end_time: item.tender_end_time ?? null,
      purchaser: item.purchaser ?? null,
      agency: item.agency ?? null,
      purchase_method: item.purchase_method ?? null,
      winning_bidder: item.winning_bidder ?? null,
      winning_amount: item.winning_amount ?? null,
      contacts: item.contacts || [],
      file_urls: item.file_urls || [],
      has_annex: Boolean(item.has_annex || (item.file_urls && item.file_urls.length > 0)),
      brief_text: item.brief_text || '',
      content: item.content,
      keyword_score: item.keyword_score ?? 0,
      relevance_score: item.relevance_score ?? 0,
      category: item.category || 'general',
      is_hot: Boolean(item.is_hot),
      hot_score: item.hot_score ?? 0,
      extra_meta: item.extra_meta || {},
      created_at: item.created_at ?? null,
    };

    setDrawerNotice(placeholder);
    setDrawerOpen(true);

    if (!item.id) {
      setDrawerLoading(false);
      return;
    }

    setDrawerLoading(true);
    try {
      const res = await newsApi.getNoticeDetail(item.id);
      if (!mountedRef.current || drawerReqSeqRef.current !== seq) return;
      if (res.data?.notice) {
        setDrawerNotice(res.data.notice);
      }
    } catch (e) {
      if (!mountedRef.current || drawerReqSeqRef.current !== seq) return;
      setDrawerError(getApiErrorMessage(e, '加载标讯详情失败'));
    } finally {
      if (mountedRef.current && drawerReqSeqRef.current === seq) {
        setDrawerLoading(false);
      }
    }
  };

  const handleStartEditNotice = () => {
    if (!drawerNotice) return;
    setDrawerError('');
    setEditForm({
      notice_type: drawerNotice.notice_type || '',
      area: drawerNotice.area || '',
      purchaser: drawerNotice.purchaser || '',
      agency: drawerNotice.agency || '',
      project_code: drawerNotice.project_code || '',
      budget: drawerNotice.budget || '',
      tender_end_time: drawerNotice.tender_end_time || '',
      purchase_method: drawerNotice.purchase_method || '',
      category: drawerNotice.category || 'general',
    });
    setIsEditingNotice(true);
  };

  const handleSaveNoticeEdit = async () => {
    if (!drawerNotice?.id) return;
    setSavingNoticeEdit(true);
    setDrawerError('');
    try {
      const res = await newsApi.updateNotice(drawerNotice.id, editForm);
      const updated = res.data?.notice;
      if (updated) {
        setDrawerNotice(updated);
        setNotices((prev) => prev.map((n) => (n.id === updated.id ? { ...n, ...updated } : n)));
        setHotItems((prev) => prev.map((h) => (h.id === updated.id ? { ...h, ...updated } : h)));
        setTaskPreviewItems((prev) => prev.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)));
      }
      setIsEditingNotice(false);
      showToast('公告信息修改已保存');
    } catch (e) {
      setDrawerError(getApiErrorMessage(e, '保存字段修正失败'));
    } finally {
      setSavingNoticeEdit(false);
    }
  };

  const handleDeleteNotice = async (noticeId: string) => {
    if (!canManageNews) return;
    setDeletingNoticeId(noticeId);
    setError('');
    try {
      await newsApi.deleteNotice(noticeId);
      setConfirmDeleteId(null);
      if (drawerNotice?.id === noticeId) {
        closeDetailDrawer();
        setDrawerNotice(null);
      }
      showToast('标讯已删除');
      await loadNotices();
      void refreshUnfilteredLibraryTotal();
      void loadTodayHot();
    } catch (e) {
      setError(getApiErrorMessage(e, '删除标讯失败'));
    } finally {
      setDeletingNoticeId(null);
    }
  };

  const handleConvertToProject = async (
    notice: { id?: string; title: string },
    downloadAttachments: boolean = true,
  ) => {
    const reportConvertError = (msg: string) => {
      if (drawerOpenRef.current) setDrawerError(msg);
      else setError(msg);
    };
    if (!canCreateProject) {
      reportConvertError('当前账号暂无创建标书项目权限，请联系管理员开启「项目创建」权限');
      return;
    }
    const activeConvertingId =
      convertingId ||
      useTaskStore.getState().getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY)?.convertingNoticeId;
    if (activeConvertingId) return;
    if (!notice.id) {
      reportConvertError('该记录尚未入库，无法直接立项，请先从标讯库中打开');
      return;
    }
    const initProgress: ConvertProgressState = {
      taskId: '',
      noticeId: notice.id,
      title: notice.title,
      progress: 0.08,
      message: '正在提交立项与附件拉取任务...',
      elapsedSeconds: 0,
    };
    setConvertingId(notice.id);
    setConvertProgress(initProgress);
    setCompletedConvertProject(null);
    patchNewsSnapshot({
      convertingNoticeId: notice.id,
      convertProgress: initProgress,
      completedConvertProject: null,
    });
    if (drawerOpenRef.current) setDrawerError('');
    else setError('');
    try {
      const res = await newsApi.convertToProject(
        notice.id,
        { download_attachments: downloadAttachments },
        { asyncMode: true },
      );
      const taskId = res.data?.task_id;
      if (taskId) {
        const startedProgress: ConvertProgressState = {
          taskId,
          noticeId: notice.id,
          title: notice.title,
          progress: 0.1,
          message: '正在创建项目并准备下载公开附件...',
          elapsedSeconds: 0,
        };
        setConvertProgress(startedProgress);
        patchNewsSnapshot({
          convertingNoticeId: notice.id,
          convertTaskId: taskId,
          convertProgress: startedProgress,
        });
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'news_to_project',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.1,
          progress_message: '正在创建项目并准备下载公开附件...',
          project_id: null,
          meta: { notice_id: notice.id, title: notice.title },
        });
        if (res.data.already_running) {
          showToast('该标讯正在后台立项中，已自动接续进度', 'info');
        }
        await pollConvertToProjectTask(taskId, notice.id, notice.title, true);
        return;
      }

      if (res.data?.success && res.data.project_id) {
        useAppStore.getState().upsertProject({
          id: res.data.project_id,
          name: res.data.name || notice.title,
          status: res.data.status || 'interpreting',
          created_at: res.data.created_at || new Date().toISOString(),
          workflow: res.data.workflow,
        });
        void useAppStore.getState().refreshProjects().catch(() => undefined);
        if (mountedRef.current) {
          setCurrentProject(res.data.project_id);
          const warnings = Array.isArray(res.data.warnings) ? res.data.warnings.filter(Boolean) : [];
          const navNotices = buildConvertNavigateNotices(
            warnings,
            Boolean((res.data as { already_exists?: boolean }).already_exists),
          );
          closeDetailDrawer();
          navigate('/interpret', {
            state: navNotices.length > 0 ? { notices: navNotices } : undefined,
          });
        }
      } else if (mountedRef.current) {
        reportConvertError('立项失败，未返回有效项目编号');
      }
      patchNewsSnapshot({ convertingNoticeId: null, convertTaskId: null, convertProgress: null });
      if (mountedRef.current) {
        setConvertingId(null);
        setConvertProgress(null);
      }
    } catch (e) {
      patchNewsSnapshot({ convertingNoticeId: null, convertTaskId: null, convertProgress: null });
      if (mountedRef.current) {
        setConvertingId(null);
        setConvertProgress(null);
        reportConvertError(getApiErrorMessage(e, '一键立项失败'));
      }
    }
  };

  // ========== 标讯搜索库交互 ==========
  const handleSearchSubmit = () => {
    setSearchPage(1);
    void loadNotices({ page: 1 });
  };

  const handleSearchReset = () => {
    setSearchQ('');
    setSearchNoticeType('');
    setSearchArea('');
    setSearchSourceId('');
    setSearchHasAnnex(false);
    setSearchOnlyUnexpired(false);
    setSearchBudgetRange('');
    setSearchSortBy('pub_date');
    setSearchTaskId('');
    setSearchPage(1);
    void loadNotices({
      q: '',
      notice_type: '',
      area: '',
      source_id: '',
      has_annex: false,
      only_unexpired: false,
      budget_range: '',
      sort_by: 'pub_date',
      task_id: '',
      page: 1,
    });
  };

  const handleExportExcel = async () => {
    setExportingExcel(true);
    setError('');
    try {
      const { budget_min, budget_max } = resolveBudgetRange(searchBudgetRange);
      const res = await newsApi.exportNoticesExcel({
        q: searchQ.trim() || undefined,
        notice_type: searchNoticeType || undefined,
        area: searchArea || undefined,
        source_id: searchSourceId || undefined,
        has_annex: searchHasAnnex ? true : undefined,
        only_unexpired: searchOnlyUnexpired ? true : undefined,
        budget_min,
        budget_max,
        sort_by: searchSortBy || 'pub_date',
        task_id: searchTaskId || undefined,
      });
      const blob = new Blob([res.data], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      triggerBlobDownload(blob, `标讯检索结果_${getTodayIso()}.xlsx`);
      showToast('Excel 标讯台账已开始下载');
    } catch (e) {
      const msg = await extractBlobApiErrorMessage(e, '导出 Excel 失败');
      if (mountedRef.current) {
        setError(msg);
      }
    } finally {
      if (mountedRef.current) {
        setExportingExcel(false);
      }
    }
  };

  const handleAiPickNotices = async () => {
    const profile = companyProfile.trim();
    if (!profile) {
      setError('请先填写企业画像，再执行 AI 挑标');
      return;
    }
    const initProgress: AiPickProgressState = {
      taskId: '',
      progress: 0.08,
      message: '正在提交 AI 挑标任务...',
      elapsedSeconds: 0,
    };
    setAiPickLoading(true);
    setAiPickProgress(initProgress);
    patchNewsSnapshot({
      aiPickLoading: true,
      aiPickProgress: initProgress,
      showAiPickPanel: true,
    });
    setError('');
    try {
      const { budget_min, budget_max } = resolveBudgetRange(searchBudgetRange);
      const aiPickPayload: ExtendedNoticeAIPickRequest = {
        company_profile: profile,
        threshold: aiMatchThreshold,
        limit: aiPickLimit,
        q: searchQ.trim() || undefined,
        source_id: searchSourceId || undefined,
        notice_type: searchNoticeType || undefined,
        area: searchArea || undefined,
        has_annex: searchHasAnnex ? true : undefined,
        budget_min,
        budget_max,
        task_id: searchTaskId || undefined,
        only_unexpired: searchOnlyUnexpired,
      };
      const res = await newsApi.aiPickNotices(aiPickPayload, { asyncMode: true });
      const taskId = res.data?.task_id;
      if (taskId) {
        const startedProgress: AiPickProgressState = {
          taskId,
          progress: 0.1,
          message: '正在筛选候选标讯并逐条进行 AI 匹配打分...',
          elapsedSeconds: 0,
        };
        setAiPickProgress(startedProgress);
        patchNewsSnapshot({
          aiPickLoading: true,
          aiPickTaskId: taskId,
          aiPickProgress: startedProgress,
          showAiPickPanel: true,
        });
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'news_ai_pick',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.1,
          progress_message: '正在筛选候选标讯并逐条进行 AI 匹配打分...',
          project_id: null,
        });
        if (res.data.already_running) {
          showToast('已有 AI 挑标任务正在后台执行，已自动接续进度', 'info');
        }
        await pollAiPickTask(taskId);
        return;
      }

      if (!res.data?.success) {
        patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
        if (mountedRef.current) {
          setAiPickLoading(false);
          setAiPickProgress(null);
          setError(res.data?.error || getLlmFailureFallback('AI 挑标'));
        }
        return;
      }
      const syncPickResult = res.data as ExtendedNoticeAIPickResponse;
      patchNewsSnapshot({
        aiPickLoading: false,
        aiPickTaskId: null,
        aiPickProgress: null,
        aiPickResult: syncPickResult,
        showAiPickPanel: true,
      });
      if (mountedRef.current) {
        setAiPickLoading(false);
        setAiPickProgress(null);
        setAiPickResult(syncPickResult);
        const matched = syncPickResult.matched_count ?? (syncPickResult.items?.length || 0);
        const scanned = syncPickResult.scanned_count ?? 0;
        const failedBatches = syncPickResult.failed_batches ?? 0;
        const warningText = syncPickResult.warnings?.length ? syncPickResult.warnings.join('；') : '';
        if (failedBatches > 0 || warningText) {
          showToast(
            `AI 挑标完成（部分批次失败）：评估 ${scanned} 条，命中 ${matched} 条。${warningText || `有 ${failedBatches} 个批次评分失败`}`,
            'warning',
          );
        } else {
          showToastUnlessTabVisible('notices', `AI 挑标完成：评估 ${scanned} 条标讯，命中 ${matched} 条高匹配商机`);
        }
        void loadNotices();
      }
    } catch (e) {
      patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
      if (mountedRef.current) {
        setAiPickLoading(false);
        setAiPickProgress(null);
        setError(getApiErrorMessage(e, getLlmFailureFallback('AI 挑标')));
      }
    }
  };

  const handlePageChange = (nextPage: number) => {
    const clamped = Math.max(1, Math.min(totalPages, nextPage));
    setSearchPage(clamped);
    void loadNotices({ page: clamped });
  };

  const handlePageSizeChange = (nextSize: number) => {
    setSearchPageSize(nextSize);
    setSearchPage(1);
    void loadNotices({ page: 1, page_size: nextSize });
  };

  // ========== 粘贴网页公告导入 ==========
  const openPasteImportModal = (preselectSourceId?: string) => {
    setManualError('');
    if (preselectSourceId && sourceMap.has(preselectSourceId)) {
      setManualSourceId(preselectSourceId);
      setManualCustomSource('');
    }
    setManualModalOpen(true);
  };

  const handleJumpToNoticesWithCrawlFilter = (usedKeywords?: string, usedRegion?: string) => {
    const nextQ = extractPrimarySearchKeyword(usedKeywords);
    const provinces = catalog?.provinces || [];
    const nextArea =
      usedRegion &&
      usedRegion !== 'all' &&
      usedRegion !== '全国' &&
      (provinces.length === 0 || provinces.includes(usedRegion))
        ? usedRegion
        : '';
    setSearchQ(nextQ);
    setSearchNoticeType('');
    setSearchArea(nextArea);
    setSearchSourceId('');
    setSearchHasAnnex(false);
    setSearchOnlyUnexpired(false);
    setSearchBudgetRange('');
    setSearchSortBy('pub_date');
    setSearchTaskId('');
    setSearchPage(1);
    setActiveTab('notices');
    void loadNotices({
      q: nextQ,
      notice_type: '',
      area: nextArea,
      source_id: '',
      has_annex: false,
      only_unexpired: false,
      budget_range: '',
      sort_by: 'pub_date',
      task_id: '',
      page: 1,
    });
  };

  const resolveSiteHomeUrl = (entry: DirectCrawlSiteNotice): string => {
    if (entry.home_url && isPublicExternalUrl(entry.home_url)) {
      return entry.home_url;
    }
    if (entry.source_id) {
      const spec = sourceMap.get(entry.source_id);
      if (spec) {
        return spec.home_url || spec.origin || '';
      }
    }
    return '';
  };

  const handleSubmitManualNotice = async () => {
    if (!manualTitle.trim() && !manualContent.trim()) {
      setManualError('请至少填写公告标题或粘贴公告正文');
      return;
    }
    setManualSubmitting(true);
    setManualError('');
    try {
      const selectedSpec = manualSourceId !== 'custom' ? sourceMap.get(manualSourceId) : undefined;
      const fallbackTitle =
        manualTitle.trim() ||
        (manualContent
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) || ''
        ).slice(0, 120);
      const res = await newsApi.createManualNotice({
        title: fallbackTitle,
        url: manualUrl.trim() || undefined,
        source_id: manualSourceId || 'custom',
        source:
          manualSourceId === 'custom'
            ? manualCustomSource.trim() || '网页粘贴导入'
            : selectedSpec?.name || '',
        pub_date: manualPubDate || undefined,
        project_code: manualProjectCode.trim() || undefined,
        content: manualContent.trim() || undefined,
      });

      setManualModalOpen(false);
      setManualError('');
      setManualTitle('');
      setManualUrl('');
      setManualSourceId('custom');
      setManualCustomSource('');
      setManualPubDate(getTodayIso());
      setManualProjectCode('');
      setManualContent('');

      if (res.data?.duplicate) {
        showToast('检测到相同公告已存在，已为您打开既有记录', 'warning');
      } else {
        showToast('导入成功，已自动提取关键字段并入库');
      }
      await loadNotices({ page: 1 });
      void refreshUnfilteredLibraryTotal();
      setSearchPage(1);
      if (res.data?.notice) {
        setDrawerError('');
        setDrawerNotice(res.data.notice);
        setIsEditingNotice(false);
        setDrawerOpen(true);
      }
    } catch (e) {
      setManualError(getApiErrorMessage(e, '粘贴导入公告失败'));
    } finally {
      setManualSubmitting(false);
    }
  };

  // ========== 源头直采操作（后台异步任务 + 增量落库，切走 Tab 不断连） ==========
  const handleCancelCrawlWait = async () => {
    if (cancellingTaskMap['crawl']) return;
    const activeTaskId =
      crawlTaskId ||
      useTaskStore.getState().getPageSnapshot<NewsWorkspaceSnapshot>(NEWS_SNAPSHOT_KEY)?.crawlTaskId;
    setTaskCancelling('crawl', true);
    try {
      let alreadyEnded = false;
      if (activeTaskId) {
        try {
          const cancelRes = await tasksApi.cancel(activeTaskId);
          alreadyEnded = cancelRes.data?.cancelled === false;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status !== 404) {
            setError(getApiErrorMessage(e, '停止查找任务失败'));
            return;
          }
          alreadyEnded = true;
        }
        useTaskStore.getState().markTaskConsumed(activeTaskId);
      }
      crawlPollTokenRef.current += 1;
      if (crawlAbortRef.current) {
        crawlAbortRef.current.abort();
        crawlAbortRef.current = null;
      }
      setCrawlTaskId(null);
      setCrawlProgress(null);
      setCrawlingTarget('');
      patchNewsSnapshot({
        crawlTaskId: null,
        crawlProgress: null,
        crawlingTarget: '',
      });
      showToast(
        alreadyEnded
          ? '查找任务已结束'
          : '已停止查找任务（已完成站点的标讯已保存在标讯库）',
        'info',
      );
      void loadCatalog();
      void loadNotices({ page: 1 });
      void refreshUnfilteredLibraryTotal();
    } finally {
      setTaskCancelling('crawl', false);
    }
  };

  const executeStreamCrawl = async (
    targetKey: string,
    targetLabel: string,
    estimatedTotal: number,
    payload: {
      source_ids?: string[];
      regions?: string[];
      biz_nets?: string[];
    },
    overrideKeywords?: string,
    usedRegionOverride?: string,
  ) => {
    const kw = (overrideKeywords !== undefined ? overrideKeywords : crawlKeywords).trim();
    const usedRegion =
      usedRegionOverride !== undefined
        ? usedRegionOverride
        : payload.regions && payload.regions.length === 1
          ? payload.regions[0]
          : '';
    const requestPayload = {
      ...payload,
      keywords: kw || undefined,
      must_contain_keywords: crawlMustContain.trim() || undefined,
      exclude_keywords: crawlExclude.trim() || undefined,
      lookback_hours: crawlLookbackHours,
      max_pages: crawlMaxPages,
      pace: crawlPace,
      strict_filter: !crawlKeepUnmatched,
    };

    const initialProgress: CrawlProgressState = {
      targetLabel,
      totalSources: Math.max(1, estimatedTotal),
      completedSources: 0,
      items: [],
    };

    setCrawlingTarget(targetKey);
    setError('');
    setCrawlProgress(initialProgress);
    patchNewsSnapshot({
      crawlingTarget: targetKey,
      crawlTargetLabel: targetLabel,
      crawlUsedKeywords: kw,
      crawlUsedRegion: usedRegion,
      crawlProgress: initialProgress,
    });

    // 优先走后端 TaskManager 异步查找（切 Tab 不断连、每源增量写库）
    try {
      const startRes = await newsApi.startAsyncCrawl(requestPayload);
      const taskId = startRes.data?.task_id;
      if (taskId) {
        setCrawlTaskId(taskId);
        patchNewsSnapshot({
          crawlTaskId: taskId,
          crawlingTarget: targetKey,
          crawlTargetLabel: targetLabel,
          crawlUsedKeywords: kw,
          crawlUsedRegion: usedRegion,
          crawlProgress: initialProgress,
        });
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'news_crawl',
          status: (startRes.data.status as BackgroundTaskResponse['status']) || 'running',
          project_id: null,
        });
        if (startRes.data.already_running) {
          showToast('已有查找任务在后台运行中，已自动接续实时进度', 'info');
        }
        await pollCrawlTask(taskId, targetLabel, kw, usedRegion);
        return;
      }
    } catch (asyncErr) {
      const status = (asyncErr as { response?: { status?: number } })?.response?.status;
      if (status !== 404 && status !== 405 && status !== 501) {
        setCrawlTaskId(null);
        setCrawlProgress(null);
        setCrawlingTarget('');
        patchNewsSnapshot({
          crawlTaskId: null,
          crawlProgress: null,
          crawlingTarget: '',
        });
        setError(getApiErrorMessage(asyncErr, `启动「${targetLabel}」查找失败`));
        return;
      }
    }

    // 仅当旧版服务端未提供 /crawl/async 时回退 SSE 流式直采
    crawlAbortRef.current?.abort();
    const controller = new AbortController();
    crawlAbortRef.current = controller;

    const handleStreamEvent = (evt: CrawlStreamEvent) => {
      if (evt.type === 'init') {
        setCrawlProgress((prev) =>
          prev
            ? {
                ...prev,
                totalSources: Math.max(1, evt.total_sources || prev.totalSources),
              }
            : prev,
        );
        return;
      }
      if (evt.type === 'source_start') {
        setCrawlProgress((prev) => {
          if (!prev) return prev;
          const exists = prev.items.some((it) => it.source_id === evt.source_id);
          const nextItems: CrawlProgressItem[] = exists
            ? prev.items.map((it) =>
                it.source_id === evt.source_id ? { ...it, status: 'running' } : it,
              )
            : [
                ...prev.items,
                {
                  source_id: evt.source_id,
                  site: evt.site || evt.source_id,
                  status: 'running',
                },
              ];
          return {
            ...prev,
            totalSources: Math.max(1, evt.total_sources || prev.totalSources),
            completedSources: evt.completed ?? prev.completedSources,
            items: nextItems,
          };
        });
        return;
      }
      if (evt.type === 'source_done') {
        const normalizedStatus: CrawlProgressItem['status'] =
          evt.status === 'blocked'
            ? 'blocked'
            : evt.status === 'manual'
              ? 'manual'
              : evt.status === 'error'
                ? 'error'
                : 'ok';
        setCrawlProgress((prev) => {
          if (!prev) return prev;
          const exists = prev.items.some((it) => it.source_id === evt.source_id);
          const nextItem: CrawlProgressItem = {
            source_id: evt.source_id,
            site: evt.site || evt.source_id,
            status: normalizedStatus,
            crawled_count: evt.crawled_count,
            duplicates: evt.duplicates,
            message: evt.message,
          };
          const nextItems = exists
            ? prev.items.map((it) => (it.source_id === evt.source_id ? nextItem : it))
            : [...prev.items, nextItem];
          return {
            ...prev,
            totalSources: Math.max(1, evt.total_sources || prev.totalSources),
            completedSources: evt.completed ?? prev.completedSources,
            items: nextItems,
          };
        });
      }
    };

    try {
      const data = await newsApi.streamDirectCrawl(
        requestPayload,
        handleStreamEvent,
        controller.signal,
      );
      const nextReport: CrawlReportState = { targetLabel, usedKeywords: kw, usedRegion, data };
      patchNewsSnapshot({
        crawlTaskId: null,
        crawlProgress: null,
        crawlingTarget: '',
        crawlReport: nextReport,
      });
      if (mountedRef.current) {
        setCrawlProgress(null);
        setCrawlReport(nextReport);
        const savedCount = data.saved_count ?? 0;
        showToastUnlessTabVisible('crawler', `「${targetLabel}」查找完成，新增入库 ${savedCount} 条`);
        if (savedCount > 0) {
          const firstTitle = data.results?.[0]?.title || '';
          void showDesktopNotification(
            `标讯更新完成：新增 ${savedCount} 条招投标商机`,
            firstTitle ? `来源「${targetLabel}」：${firstTitle}` : `「${targetLabel}」已新增入库 ${savedCount} 条标讯`,
          );
        }
        void loadCatalog();
        void loadNotices({ page: 1 });
        void refreshUnfilteredLibraryTotal();
      }
    } catch (e) {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
        return;
      }
      patchNewsSnapshot({ crawlTaskId: null, crawlProgress: null, crawlingTarget: '' });
      if (mountedRef.current) {
        setCrawlProgress(null);
        setError(getApiErrorMessage(e, `查找「${targetLabel}」标讯失败`));
      }
    } finally {
      if (crawlAbortRef.current === controller) {
        crawlAbortRef.current = null;
      }
      patchNewsSnapshot({ crawlingTarget: '' });
      if (mountedRef.current) {
        setCrawlingTarget('');
      }
    }
  };

  const handleDirectCrawlSource = async (source: TenderSourceSpec) => {
    await executeStreamCrawl(
      source.id,
      source.name,
      1,
      { source_ids: [source.id] },
      undefined,
      source.region && source.region !== '全国' ? source.region : '',
    );
  };

  const handleDirectCrawlRegion = async (
    region: string,
    label: string,
    overrideKeywords?: string,
  ) => {
    const sources = catalog?.sources || [];
    const effectiveKw = overrideKeywords !== undefined ? overrideKeywords : crawlKeywords;
    const hasKeyword = Boolean(effectiveKw.trim() || crawlMustContain.trim());
    if (region === 'all') {
      // 未指定特定地区时交由后端按关键词智能调度支持站内检索的综合政采核心源，避免空跑全部 75 个源导致超时
      const est = hasKeyword ? Math.min(18, Math.max(12, searchableSourceCount)) : 10;
      await executeStreamCrawl('region:all', label, est, {}, effectiveKw, '');
      return;
    }
    const targetCount = sources.filter((s) => (s.region || '全国') === region).length;
    await executeStreamCrawl(
      `region:${region}`,
      label,
      Math.max(1, targetCount),
      { regions: [region] },
      effectiveKw,
      region,
    );
  };

  const handleQuickOnboardCrawl = () => {
    const kw = onboardKeywords.trim();
    setCrawlerRegionFilter(onboardRegion);
    setCrawlKeywords(kw);
    setActiveTab('crawler');
    const selectedSpec = regionList.find((r) => r.region === onboardRegion);
    const label =
      onboardRegion === 'all'
        ? kw
          ? '全网智能优选核心检索源'
          : '全网核心精选源'
        : `${onboardRegion}（${selectedSpec?.source_count || 0} 站）`;
    void handleDirectCrawlRegion(onboardRegion, label, kw);
  };

  const handleResetBreaker = async (sourceId?: string) => {
    setResettingBreakerId(sourceId || '__all__');
    setError('');
    try {
      await newsApi.resetBreaker(sourceId);
      await loadCatalog();
      showToast(sourceId ? '已重新连接该受限站点' : '已重试全部受限站点');
    } catch (e) {
      setError(getApiErrorMessage(e, '重新连接站点失败'));
    } finally {
      setResettingBreakerId('');
    }
  };

  // ========== 今日热点/商机操作 ==========
  const handleRefreshHot = async () => {
    if (hotRefreshing && hotRefreshProgress?.taskId) return;
    const initProgress: HotRefreshProgressState = {
      taskId: '',
      progress: 0.08,
      message: '正在提交刷新今日热点任务...',
      elapsedSeconds: 0,
    };
    setHotRefreshing(true);
    setHotRefreshProgress(initProgress);
    patchNewsSnapshot({
      hotRefreshing: true,
      hotRefreshProgress: initProgress,
    });
    setError('');
    try {
      const res = await newsApi.refreshHot({ asyncMode: true });
      const taskId = res.data?.task_id;
      if (taskId) {
        const startedProgress: HotRefreshProgressState = {
          taskId,
          progress: 0.1,
          message: '正在加载已启用监控任务并刷新今日热点源...',
          elapsedSeconds: 0,
        };
        setHotRefreshProgress(startedProgress);
        patchNewsSnapshot({
          hotRefreshing: true,
          hotRefreshTaskId: taskId,
          hotRefreshProgress: startedProgress,
        });
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'news_refresh_hot',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.1,
          progress_message: startedProgress.message,
          project_id: null,
          meta: { label: '刷新今日热点商机' },
        });
        if (res.data.already_running) {
          showToast('今日热点正在后台刷新中，已自动接续实时进度', 'info');
        }
        await pollHotRefreshTask(taskId);
        return;
      }

      if (res.data.success) {
        if (mountedRef.current) {
          await loadTodayHot();
          void loadNotices();
          showToast(res.data.message || '今日热点/商机已刷新');
        }
      } else if (mountedRef.current) {
        setError(res.data.message || '刷新失败');
      }
      patchNewsSnapshot({
        hotRefreshing: false,
        hotRefreshTaskId: null,
        hotRefreshProgress: null,
      });
      if (mountedRef.current) {
        setHotRefreshing(false);
        setHotRefreshProgress(null);
      }
    } catch (e) {
      patchNewsSnapshot({
        hotRefreshing: false,
        hotRefreshTaskId: null,
        hotRefreshProgress: null,
      });
      if (mountedRef.current) {
        setHotRefreshing(false);
        setHotRefreshProgress(null);
        setError(getApiErrorMessage(e, '刷新今日热点失败'));
      }
    }
  };

  // ========== 监控任务操作 ==========
  const toggleNewTaskRegion = (region: string) => {
    setNewTaskRegions((prev) =>
      prev.includes(region) ? prev.filter((r) => r !== region) : [...prev, region],
    );
  };

  const toggleNewTaskSource = (sourceId: string) => {
    setNewTaskSources((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  };

  const handleAddTask = async () => {
    if (!newTaskName.trim() || !newTaskKeywords.trim()) {
      setError('请填写任务名称与「包含以下任一关键词」');
      return;
    }
    setCreatingTask(true);
    setError('');
    try {
      const customUrls = newTaskCustomSites
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const mergedSites = Array.from(new Set([...newTaskSources, ...customUrls]));

      await newsApi.createTask({
        name: newTaskName.trim(),
        keywords: newTaskKeywords.trim(),
        exclude_keywords: newTaskExclude.trim(),
        must_contain_keywords: newTaskMustContain.trim(),
        regions: newTaskRegions,
        sites: mergedSites,
        lookback_hours: newTaskLookback,
        max_pages: newTaskMaxPages,
        interval_minutes: newTaskInterval,
        webhook_url: newTaskWebhook.trim() || undefined,
      });

      setNewTaskName('');
      setNewTaskKeywords('');
      setNewTaskExclude('');
      setNewTaskMustContain('');
      setNewTaskRegions([]);
      setNewTaskSources([]);
      setNewTaskSiteRegionFilter('all');
      setNewTaskCustomSites('');
      setNewTaskWebhook('');
      setNewTaskLookback(usePreferencesStore.getState().defaultNewsLookbackHours);
      setNewTaskMaxPages(usePreferencesStore.getState().defaultNewsMaxPages);
      setNewTaskInterval(60);
      setShowAddTask(false);
      showToast('监控任务创建成功');
      await loadTasks();
      void loadSchedulerStatus();
    } catch (e) {
      setError(getApiErrorMessage(e, '创建监控任务失败'));
    } finally {
      setCreatingTask(false);
    }
  };

  const openEditTaskModal = (task: MonitorTaskItem) => {
    const knownSourceIds = new Set((catalog?.sources || []).map((s) => s.id));
    const builtinSites: string[] = [];
    const customUrls: string[] = [];
    for (const rawSite of task.sites || []) {
      const trimmed = String(rawSite || '').trim();
      if (!trimmed) continue;
      if (knownSourceIds.has(trimmed) || !/^https?:\/\//i.test(trimmed)) {
        builtinSites.push(trimmed);
      } else {
        customUrls.push(trimmed);
      }
    }
    const regions = Array.isArray(task.regions) ? [...task.regions] : [];
    const customSites = customUrls.join(', ');
    const lookback = task.lookback_hours ?? 72;
    const maxPages = task.max_pages ?? 2;
    const interval = task.interval_minutes ?? 60;
    // 顺序须与 editTaskFormSnapshot 一致
    editTaskInitialSnapshotRef.current = JSON.stringify([
      task.name || '',
      task.keywords || '',
      task.must_contain_keywords || '',
      task.exclude_keywords || '',
      regions,
      builtinSites,
      customSites,
      lookback,
      maxPages,
      interval,
      task.webhook_url || '',
      Boolean(task.enabled),
    ]);
    setEditingTask(task);
    setEditTaskName(task.name || '');
    setEditTaskKeywords(task.keywords || '');
    setEditTaskMustContain(task.must_contain_keywords || '');
    setEditTaskExclude(task.exclude_keywords || '');
    setEditTaskRegions(regions);
    setEditTaskSources(builtinSites);
    setEditTaskSiteRegionFilter('all');
    setEditTaskCustomSites(customSites);
    setEditTaskLookback(lookback);
    setEditTaskMaxPages(maxPages);
    setEditTaskInterval(interval);
    setEditTaskWebhook(task.webhook_url || '');
    setEditTaskEnabled(Boolean(task.enabled));
    setEditTaskError('');
  };

  const toggleEditTaskRegion = (region: string) => {
    setEditTaskRegions((prev) =>
      prev.includes(region) ? prev.filter((r) => r !== region) : [...prev, region],
    );
  };

  const toggleEditTaskSource = (sourceId: string) => {
    setEditTaskSources((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  };

  const handleSaveEditTask = async () => {
    if (!editingTask) return;
    if (!editTaskName.trim() || !editTaskKeywords.trim()) {
      setEditTaskError('请填写任务名称与「包含以下任一关键词」');
      return;
    }
    setSavingEditTask(true);
    setEditTaskError('');
    try {
      const customUrls = editTaskCustomSites
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const mergedSites = Array.from(new Set([...editTaskSources, ...customUrls]));
      await newsApi.updateTask(editingTask.id, {
        name: editTaskName.trim(),
        keywords: editTaskKeywords.trim(),
        must_contain_keywords: editTaskMustContain.trim(),
        exclude_keywords: editTaskExclude.trim(),
        regions: editTaskRegions,
        sites: mergedSites,
        lookback_hours: editTaskLookback,
        max_pages: editTaskMaxPages,
        interval_minutes: Math.max(5, Math.round(editTaskInterval || 60)),
        webhook_url: editTaskWebhook.trim(),
        enabled: editTaskEnabled,
      });
      const updatedName = editTaskName.trim();
      setEditingTask(null);
      setEditTaskError('');
      showToast(`共享监控任务「${updatedName}」已更新`);
      await loadTasks();
      void loadSchedulerStatus();
    } catch (e) {
      setEditTaskError(getApiErrorMessage(e, '保存监控任务修改失败'));
    } finally {
      setSavingEditTask(false);
    }
  };

  const handleConfirmDeleteTask = async () => {
    if (!canManageNews || !confirmDeleteTask || deletingTaskId) return;
    const target = confirmDeleteTask;
    setDeletingTaskId(target.id);
    setDeleteTaskError('');
    try {
      await newsApi.deleteTask(target.id);
      setConfirmDeleteTask(null);
      if (taskPreviewTaskId === target.id) {
        setTaskPreviewItems([]);
        setTaskPreviewTitle('');
        setTaskPreviewTaskId('');
        patchNewsSnapshot({
          taskPreviewItems: [],
          taskPreviewTitle: '',
          taskPreviewTaskId: '',
        });
      }
      if (searchTaskId === target.id) {
        setSearchTaskId('');
      }
      showToast(`监控任务「${target.name}」及其关联标讯已删除`);
      await loadTasks();
      void loadSchedulerStatus();
      void loadNotices({ task_id: searchTaskId === target.id ? '' : searchTaskId, page: 1 });
      void refreshUnfilteredLibraryTotal();
      void loadTodayHot();
    } catch (e) {
      setDeleteTaskError(getApiErrorMessage(e, '删除监控任务失败'));
    } finally {
      setDeletingTaskId(null);
    }
  };

  const handleToggleTask = async (task: MonitorTaskItem) => {
    if (togglingTaskId === task.id) return;
    setTogglingTaskId(task.id);
    setError('');
    try {
      const nextEnabled = !task.enabled;
      await newsApi.updateTask(task.id, { enabled: nextEnabled });
      await loadTasks();
      void loadSchedulerStatus();
      showToast(
        nextEnabled
          ? `已启用团队共享监控任务「${task.name}」`
          : `已暂停团队共享监控任务「${task.name}」`,
      );
    } catch (e) {
      setError(getApiErrorMessage(e, '切换任务状态失败'));
    } finally {
      setTogglingTaskId((prev) => (prev === task.id ? null : prev));
    }
  };

  const handleRunTask = async (task: MonitorTaskItem) => {
    if (monitorTaskProgressMap[task.id]) return;
    const initProgress: MonitorTaskProgressState = {
      taskId: '',
      monitorTaskId: task.id,
      taskType: 'news_task_run',
      taskName: task.name,
      progress: 0.08,
      message: `正在提交任务「${task.name}」的更新请求...`,
      elapsedSeconds: 0,
    };
    setRunningTaskId(task.id);
    setTaskActionLabel('更新中...');
    upsertMonitorTaskProgress(initProgress);
    patchNewsSnapshot({ runningTaskId: task.id, taskActionLabel: '更新中...' });
    setError('');
    try {
      const res = await newsApi.runTask(task.id, { asyncMode: true });
      const bgTaskId = res.data?.task_id;
      if (bgTaskId) {
        const startedProgress: MonitorTaskProgressState = {
          taskId: bgTaskId,
          monitorTaskId: task.id,
          taskType: 'news_task_run',
          taskName: task.name,
          progress: 0.1,
          message: `正在准备任务「${task.name}」的招采来源...`,
          elapsedSeconds: 0,
        };
        upsertMonitorTaskProgress(startedProgress);
        useTaskStore.getState().notifyTaskStarted({
          task_id: bgTaskId,
          task_type: 'news_task_run',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.1,
          progress_message: startedProgress.message,
          project_id: null,
          meta: { monitor_task_id: task.id, task_name: task.name },
        });
        if (res.data.already_running) {
          showToast(`任务「${task.name}」正在后台更新中，已自动接续实时进度`, 'info');
        }
        await pollMonitorBgTask({
          taskId: bgTaskId,
          monitorTaskId: task.id,
          taskType: 'news_task_run',
          taskName: task.name,
        });
        return;
      }

      if (res.data.success) {
        const data = res.data.data || {};
        const saved = data.saved_count ?? 0;
        const crawled = data.total_crawled ?? 0;
        // 拉取该任务最新落库记录（带完整数据库 ID，支持打开详情和一键立项）
        const listRes = await newsApi.listResults(task.id);
        const items: TenderNoticeItem[] = listRes.data.results || data.results || [];
        const previewTitle = `任务「${task.name}」最新更新结果`;
        removeMonitorTaskProgress(task.id);
        patchNewsSnapshot({
          runningTaskId: '',
          taskActionLabel: '',
          taskPreviewTitle: previewTitle,
          taskPreviewTaskId: task.id,
          taskPreviewItems: items,
        });
        if (saved > 0) {
          const firstTitle = items[0]?.title || '';
          void showDesktopNotification(
            `监控任务发现 ${saved} 条新商机`,
            firstTitle ? `任务「${task.name}」：${firstTitle}` : `任务「${task.name}」本次新增入库 ${saved} 条标讯`,
          );
        }
        if (mountedRef.current) {
          setRunningTaskId('');
          setTaskActionLabel('');
          showToastUnlessTabVisible('tasks', `「${task.name}」更新完成：扫描 ${crawled} 条，新增入库 ${saved} 条`);
          await loadTasks();
          setTaskPreviewTitle(previewTitle);
          setTaskPreviewTaskId(task.id);
          setTaskPreviewItems(items);
          void loadNotices({ page: 1 });
          void refreshUnfilteredLibraryTotal();
        }
      } else {
        removeMonitorTaskProgress(task.id);
        patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
        if (mountedRef.current) {
          setRunningTaskId('');
          setTaskActionLabel('');
          setError(res.data.error || '更新任务失败');
        }
      }
    } catch (e) {
      removeMonitorTaskProgress(task.id);
      patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
      if (mountedRef.current) {
        setRunningTaskId('');
        setTaskActionLabel('');
        setError(getApiErrorMessage(e, `更新任务「${task.name}」失败`));
      }
    }
  };

  const handleSemanticFilter = async (task: MonitorTaskItem) => {
    if (monitorTaskProgressMap[task.id]) return;
    const initProgress: MonitorTaskProgressState = {
      taskId: '',
      monitorTaskId: task.id,
      taskType: 'news_semantic_filter',
      taskName: task.name,
      progress: 0.08,
      message: `正在提交任务「${task.name}」的 AI 挑标任务...`,
      elapsedSeconds: 0,
      threshold: aiMatchThreshold,
    };
    setRunningTaskId(task.id);
    setTaskActionLabel('AI 挑标中...');
    upsertMonitorTaskProgress(initProgress);
    patchNewsSnapshot({ runningTaskId: task.id, taskActionLabel: 'AI 挑标中...' });
    setError('');
    try {
      const profile = companyProfile.trim();
      if (!profile) {
        showToast('未填写企业画像，本次按默认规则评估，结果可能不够精准', 'warning');
      }
      const res = await newsApi.semanticFilter(task.id, profile, aiMatchThreshold, {
        asyncMode: true,
      });
      const bgTaskId = res.data?.task_id;
      if (bgTaskId) {
        const startedProgress: MonitorTaskProgressState = {
          taskId: bgTaskId,
          monitorTaskId: task.id,
          taskType: 'news_semantic_filter',
          taskName: task.name,
          progress: 0.1,
          message: `正在读取任务「${task.name}」的候选标讯...`,
          elapsedSeconds: 0,
          threshold: aiMatchThreshold,
        };
        upsertMonitorTaskProgress(startedProgress);
        useTaskStore.getState().notifyTaskStarted({
          task_id: bgTaskId,
          task_type: 'news_semantic_filter',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.1,
          progress_message: startedProgress.message,
          project_id: null,
          meta: {
            monitor_task_id: task.id,
            task_name: task.name,
            threshold: aiMatchThreshold,
          },
        });
        if (res.data.already_running) {
          showToast(`任务「${task.name}」正在后台执行 AI 挑标，已自动接续实时进度`, 'info');
        }
        await pollMonitorBgTask({
          taskId: bgTaskId,
          monitorTaskId: task.id,
          taskType: 'news_semantic_filter',
          taskName: task.name,
          threshold: aiMatchThreshold,
        });
        return;
      }

      if (res.data.success) {
        const data = res.data.data || {};
        const filtered: TenderNoticeItem[] = data.filtered || [];
        const previewTitle = `任务「${task.name}」AI 挑标结果（阈值 ${Math.round(aiMatchThreshold * 100)}%，命中 ${filtered.length} 条）`;
        removeMonitorTaskProgress(task.id);
        patchNewsSnapshot({
          runningTaskId: '',
          taskActionLabel: '',
          taskPreviewTitle: previewTitle,
          taskPreviewTaskId: task.id,
          taskPreviewItems: filtered,
        });
        if (mountedRef.current) {
          setRunningTaskId('');
          setTaskActionLabel('');
          setTaskPreviewTitle(previewTitle);
          setTaskPreviewTaskId(task.id);
          setTaskPreviewItems(filtered);
          showToastUnlessTabVisible('tasks', `AI 挑标完成，筛选出 ${filtered.length} 条高匹配商机`);
        }
      } else {
        removeMonitorTaskProgress(task.id);
        patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
        if (mountedRef.current) {
          setRunningTaskId('');
          setTaskActionLabel('');
          setError(res.data.error || getLlmFailureFallback('AI 挑标'));
        }
      }
    } catch (e) {
      removeMonitorTaskProgress(task.id);
      patchNewsSnapshot({ runningTaskId: '', taskActionLabel: '' });
      if (mountedRef.current) {
        setRunningTaskId('');
        setTaskActionLabel('');
        setError(getApiErrorMessage(e, getLlmFailureFallback('AI 挑标')));
      }
    }
  };

  const handleViewTaskResults = async (task: MonitorTaskItem) => {
    if (viewingTaskId === task.id) return;
    setViewingTaskId(task.id);
    setError('');
    try {
      const res = await newsApi.listResults(task.id);
      const items: TenderNoticeItem[] = res.data.results || [];
      const previewTitle = `任务「${task.name}」历史入库标讯（${items.length} 条）`;
      setTaskPreviewTitle(previewTitle);
      setTaskPreviewTaskId(task.id);
      setTaskPreviewItems(items);
      patchNewsSnapshot({
        taskPreviewTitle: previewTitle,
        taskPreviewTaskId: task.id,
        taskPreviewItems: items,
      });
      if (items.length === 0) {
        showToast('该任务暂无已入库标讯，可先点击「立即更新」', 'info');
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '查看任务结果失败'));
    } finally {
      setViewingTaskId((prev) => (prev === task.id ? null : prev));
    }
  };

  const handleJumpTaskToNotices = (taskId: string) => {
    setSearchTaskId(taskId);
    setSearchPage(1);
    setActiveTab('notices');
    void loadNotices({ task_id: taskId, page: 1 });
  };

  // ========== 公共小组件渲染 ==========
  const renderNoticeTypeBadge = (noticeType?: string) => {
    const label = noticeType || '招标公告';
    return <Badge variant={getNoticeTypeTone(label)}>{label}</Badge>;
  };

  const getCategoryBadge = (category: string) => {
    if (category === 'hot') {
      return (
        <Badge variant="danger">
          <Flame /> 热点
        </Badge>
      );
    }
    if (category === 'business') {
      return (
        <Badge variant="primary">
          <Briefcase /> 商机
        </Badge>
      );
    }
    return <Badge variant="neutral">一般</Badge>;
  };

  // ========== Tab 1: 标讯搜索库 ==========
  const renderNoticesTab = () => {
    const allSources = catalog?.sources || [];
    const filteredSourceOptions = searchArea
      ? [
          ...allSources.filter((s) => (s.region || '全国') === searchArea),
          ...allSources.filter((s) => (s.region || '全国') !== searchArea),
        ]
      : allSources;
    const activeFilterCount =
      (searchNoticeType ? 1 : 0) +
      (searchArea ? 1 : 0) +
      (searchSourceId ? 1 : 0) +
      (searchHasAnnex ? 1 : 0) +
      (searchOnlyUnexpired ? 1 : 0) +
      (searchBudgetRange ? 1 : 0) +
      (searchSortBy !== 'pub_date' ? 1 : 0) +
      (searchTaskId ? 1 : 0);

    return (
      <div className="flex flex-col gap-4">
        {/* 统一检索与多维筛选卡片 */}
        <Card>
          <CardContent>
          {/* 首行：核心关键词检索 + 单一主按钮 + 次级操作 */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3">
            <div
              className="flex min-w-0 flex-[1_1_100%] items-center gap-2 max-md:flex-wrap md:flex-[1_1_340px]"
            >
              <InputGroup className="min-w-0 flex-[1_1_100%] md:w-auto md:min-w-55 md:flex-1">
                <InputGroupAddon>
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  type="text"
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') handleSearchSubmit();
                  }}
                  placeholder="搜索公告标题、采购人、项目编号或正文关键词..."
                />
                {searchQ && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton
                      size="icon-xs"
                      aria-label="清空关键词"
                      onClick={() => {
                        setSearchQ('');
                        setSearchPage(1);
                        void loadNotices({ q: '', page: 1 });
                      }}
                    >
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>

              <Button
                variant="primary"
                type="button"
                onClick={handleSearchSubmit}
              >
                <Search />
                <span>检索</span>
              </Button>

              {(searchQ || activeFilterCount > 0) && (
                <Button
                  variant="ghost"
                  type="button"
                  onClick={handleSearchReset}
                >
                  <RotateCcw />
                  <span>重置</span>
                </Button>
              )}
            </div>

            {/* 可收缩并换行：手机上独占一行，避免按钮组超出卡片被裁掉 */}
            <div
              className="flex min-w-0 max-w-full flex-wrap flex-[1_1_100%] items-center gap-2 md:flex-initial"
            >
              <Button
                variant="soft"
                type="button"
                onClick={() => setShowAiPickPanel((prev) => !prev)}
                aria-expanded={showAiPickPanel}
              >
                <Sparkles />
                <span>AI 挑标</span>
                {showAiPickPanel ? <ChevronUp /> : <ChevronDown />}
              </Button>

              <Button
                variant="secondary"
                type="button"
                onClick={() => void handleExportExcel()}
                disabled={exportingExcel || noticesTotal === 0}
              >
                {exportingExcel ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Download />
                )}
                <span>{exportingExcel ? '导出中...' : '导出 Excel'}</span>
              </Button>

              <Button
                variant={showPortalNav ? 'soft' : 'ghost'}
                type="button"
                onClick={() => setShowPortalNav((prev) => !prev)}
                aria-expanded={showPortalNav}
              >
                <Compass />
                <span>官网直达</span>
                {showPortalNav ? <ChevronUp /> : <ChevronDown />}
              </Button>

              <Button
                variant="secondary"
                type="button"
                onClick={() => openPasteImportModal()}
              >
                <ClipboardPaste />
                <span>粘贴网页公告导入</span>
              </Button>
            </div>
          </div>

          {/* 次行：突出「所属地区」+ 公告类型 + 默认折叠的「更多筛选」 */}
          {(() => {
            const extraFilterCount =
              (searchSourceId ? 1 : 0) +
              (searchBudgetRange ? 1 : 0) +
              (searchSortBy !== 'pub_date' ? 1 : 0) +
              (searchOnlyUnexpired ? 1 : 0) +
              (searchHasAnnex ? 1 : 0);
            return (
              <div className="flex flex-col gap-2.5">
                <div
                  className="grid grid-cols-1 items-center gap-2.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,176px),1fr))]"
                >
                  <Select
                    value={toSelectValue(searchArea)}
                    onValueChange={(v) => {
                      const nextArea = fromSelectValue(v);
                      setSearchArea(nextArea);
                      setSearchPage(1);
                      void loadNotices({ area: nextArea, page: 1 });
                    }}
                  >
                    <SelectTrigger
                      aria-label="按所属地区筛选标书"
                      className={cn(searchArea && 'border-primary-border font-semibold')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>所属地区：全部（全国及各省市）</SelectItem>
                      {(catalog?.provinces || []).map((p) => (
                        <SelectItem key={p} value={p}>
                          所属地区：{p}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select
                    value={toSelectValue(searchNoticeType)}
                    onValueChange={(v) => {
                      const nextType = fromSelectValue(v);
                      setSearchNoticeType(nextType);
                      setSearchPage(1);
                      void loadNotices({ notice_type: nextType, page: 1 });
                    }}
                  >
                    <SelectTrigger aria-label="按公告类型筛选">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>全部公告类型</SelectItem>
                      {(catalog?.notice_types || []).map((t) => (
                        <SelectItem key={t} value={t}>
                          {t}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select
                    value={toSelectValue(searchBudgetRange)}
                    onValueChange={(v) => {
                      const nextRange = fromSelectValue(v) as BudgetRangeKey;
                      setSearchBudgetRange(nextRange);
                      setSearchPage(1);
                      void loadNotices({ budget_range: nextRange, page: 1 });
                    }}
                  >
                    <SelectTrigger aria-label="按预算范围筛选">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {BUDGET_RANGE_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value || 'all'} value={toSelectValue(opt.value)}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Button
                    variant={showMoreNoticeFilters || extraFilterCount > 0 ? 'soft' : 'secondary'}
                    type="button"
                    onClick={() => setShowMoreNoticeFilters((prev) => !prev)}
                    aria-expanded={showMoreNoticeFilters}
                    className="justify-center"
                  >
                    <Filter />
                    <span>更多筛选</span>
                    {extraFilterCount > 0 && <TabsCount>{extraFilterCount}</TabsCount>}
                    {showMoreNoticeFilters ? <ChevronUp /> : <ChevronDown />}
                  </Button>
                </div>

                {showMoreNoticeFilters && (
                  <div
                    className="grid grid-cols-1 items-center gap-2.5 rounded-md border bg-muted/50 px-3 py-2.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,168px),1fr))]"
                  >
                    <Select
                      value={toSelectValue(searchSourceId)}
                      onValueChange={(v) => {
                        const nextSourceId = fromSelectValue(v);
                        setSearchSourceId(nextSourceId);
                        setSearchPage(1);
                        void loadNotices({ source_id: nextSourceId, page: 1 });
                      }}
                    >
                      <SelectTrigger aria-label="按采集站点筛选">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SELECT_EMPTY_VALUE}>
                          全部招采站点 ({filteredSourceOptions.length} 站)
                        </SelectItem>
                        {filteredSourceOptions.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            [{s.region || '全国'}] {s.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <Select
                      value={searchSortBy}
                      onValueChange={(v) => {
                        const nextSort = v as NoticeSortKey;
                        setSearchSortBy(nextSort);
                        setSearchPage(1);
                        void loadNotices({ sort_by: nextSort, page: 1 });
                      }}
                    >
                      <SelectTrigger aria-label="标讯排序方式">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SORT_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            排序：{opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <Label
                      className={cn(
                        'h-9 cursor-pointer gap-2 rounded-md border px-3 text-sm transition-colors',
                        searchOnlyUnexpired
                          ? 'border-primary-border bg-primary-soft font-semibold text-primary-strong'
                          : 'border-input bg-card font-normal text-body',
                      )}
                    >
                      <Checkbox
                        checked={searchOnlyUnexpired}
                        onCheckedChange={(v) => {
                          const checked = v === true;
                          setSearchOnlyUnexpired(checked);
                          setSearchPage(1);
                          void loadNotices({ only_unexpired: checked, page: 1 });
                        }}
                      />
                      <span>隐藏已截止</span>
                    </Label>

                    <Label
                      className={cn(
                        'h-9 cursor-pointer gap-2 rounded-md border px-3 text-sm transition-colors',
                        searchHasAnnex
                          ? 'border-primary-border bg-primary-soft font-semibold text-primary-strong'
                          : 'border-input bg-card font-normal text-body',
                      )}
                    >
                      <Checkbox
                        checked={searchHasAnnex}
                        onCheckedChange={(v) => {
                          const checked = v === true;
                          setSearchHasAnnex(checked);
                          setSearchPage(1);
                          void loadNotices({ has_annex: checked, page: 1 });
                        }}
                      />
                      <span>仅看含公开附件</span>
                    </Label>
                  </div>
                )}
              </div>
            );
          })()}

          {/* 监控任务筛选状态条 */}
          {searchTaskId && (
            <div className="mt-2.5 flex max-w-full">
              <Badge variant="primary" className="min-w-0 shrink pr-0.5">
                <span className="min-w-0 truncate">
                  监控任务：{tasks.find((t) => t.id === searchTaskId)?.name || '已删除的任务'}
                </span>
                <Tooltip content="清除任务筛选" wrapperClassName="shrink-0">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    type="button"
                    onClick={() => {
                      setSearchTaskId('');
                      setSearchPage(1);
                      void loadNotices({ task_id: '', page: 1 });
                    }}
                    aria-label="清除任务筛选"
                    className="size-4 text-inherit after:-inset-2.5 hover:not-disabled:bg-primary-border/60 hover:not-disabled:text-primary-strong [&_svg:not([class*='size-'])]:size-3"
                  >
                    <X />
                  </Button>
                </Tooltip>
              </Badge>
            </div>
          )}

          {/* 渐进式披露：全国及各省市官方招投标网站直达导航（按地区分组） */}
          {showPortalNav && (
            <div
              className="mt-3.5 flex flex-col gap-2.5 border-t border-t-border pt-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">
                  官方招采网站直达导航（按地区）
                </span>
                <span className="text-xs text-muted-foreground">
                  点击直达官网查看，复制正文后可点击「粘贴网页公告导入」入库
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  variant={portalNavRegion === 'all' ? 'soft' : 'secondary'}
                  size="sm"
                  type="button"
                  onClick={() => setPortalNavRegion('all')}
                >
                  全部地区
                </Button>
                {regionList.map((reg) => (
                  <Button
                    variant={portalNavRegion === reg.region ? 'soft' : 'secondary'}
                    size="sm"
                    key={reg.region}
                    type="button"
                    onClick={() => setPortalNavRegion(reg.region)}
                  >
                    {reg.region} ({reg.source_count})
                  </Button>
                ))}
              </div>
              <div className="flex max-h-75 flex-col gap-2.5 overflow-y-auto pr-1">
                {(portalNavRegion === 'all' ? regionList : regionList.filter((r) => r.region === portalNavRegion)).map((reg) => {
                  const regSources = allSources.filter((s) => (s.region || '全国') === reg.region);
                  if (regSources.length === 0) return null;
                  return (
                    <div
                      className="grid grid-cols-1 items-start gap-1.5 md:grid-cols-[88px_minmax(0,1fr)] md:gap-2.5"
                      key={reg.region}
                    >
                      <Badge
                        variant="primary"
                        className="mt-0.5 h-6.5 justify-center max-md:justify-self-start"
                      >
                        <MapPin /> {reg.region}
                      </Badge>
                      <div className="flex flex-wrap gap-1.5">
                        {regSources.map((src) => (
                          <Tooltip key={src.id} content={`在系统默认浏览器打开：${src.home_url || src.origin}`}>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => openExternalUrl(src.home_url || src.origin)}
                            >
                              <span>{src.name}</span>
                              <ExternalLink className="text-muted-foreground/70" />
                            </Button>
                          </Tooltip>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          </CardContent>
        </Card>

        {/* 紧贴搜索栏下方的 AI 挑标折叠卡片 */}
        {showAiPickPanel && (
          <Card className="relative overflow-hidden">
            <div className="absolute inset-y-0 left-0 w-0.75 bg-primary" aria-hidden="true" />
            <CardContent>
            {/* 手机端：标题与收起按钮同一行，阈值与上限换到下一行 */}
            <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2.5">
              <h3 className="mr-auto inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                <Sparkles className="size-4 text-primary" />
                <span>AI 挑标</span>
              </h3>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 max-md:order-last max-md:basis-full">
                <div className="inline-flex items-center gap-1.5">
                  <Label htmlFor="news-ai-pick-threshold" className="text-xs font-normal text-muted-foreground">
                    匹配阈值
                  </Label>
                  <Select
                    value={String(Math.round(aiMatchThreshold * 100) / 100)}
                    onValueChange={(v) => setAiMatchThreshold(Number(v))}
                  >
                    <SelectTrigger id="news-ai-pick-threshold" size="sm" className="w-auto">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {buildThresholdOptions(aiMatchThreshold).map((opt) => (
                        <SelectItem key={opt.value} value={String(opt.value)}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="inline-flex items-center gap-1.5">
                  <Label htmlFor="news-ai-pick-limit" className="text-xs font-normal text-muted-foreground">
                    扫描上限
                  </Label>
                  <Select value={String(aiPickLimit)} onValueChange={(v) => setAiPickLimit(Number(v))}>
                    <SelectTrigger id="news-ai-pick-limit" size="sm" className="w-auto">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="20">20 条</SelectItem>
                      <SelectItem value="30">30 条</SelectItem>
                      <SelectItem value="50">50 条</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <Tooltip content="收起 AI 挑标" wrapperClassName="shrink-0">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  onClick={() => setShowAiPickPanel(false)}
                  aria-label="收起 AI 挑标"
                >
                  <X />
                </Button>
              </Tooltip>
            </div>

            <div className="mb-3 flex flex-col gap-1.5">
              <Label htmlFor="news-ai-pick-profile" className="text-xs">
                企业画像
              </Label>
              <Textarea
                id="news-ai-pick-profile"
                rows={3}
                value={companyProfile}
                onChange={(e) => setCompanyProfile(e.target.value)}
                placeholder="如：主营智慧园区、算力中心与电力物联网，具备电子与智能化一级资质，关注 200 万以上项目"
                className="min-h-18"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
              {/* 当前列表全部筛选条件（含预算区间、含附件、监控任务）均同步作用于 AI 挑标 */}
              <span className="text-xs text-muted-foreground min-w-0 flex-[1_1_240px]">
                {searchBudgetRange || searchHasAnnex || searchTaskId
                  ? '已同步当前列表的预算区间、含附件与监控任务筛选条件'
                  : ''}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {aiPickResult && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => {
                      setSearchSortBy('relevance');
                      setSearchPage(1);
                      void loadNotices({ sort_by: 'relevance', page: 1 });
                    }}
                  >
                    <span>主列表按 AI 匹配排序</span>
                    <ArrowRight />
                  </Button>
                )}
                <Button
                  variant="primary"
                  type="button"
                  onClick={() => void handleAiPickNotices()}
                  disabled={aiPickLoading}
                >
                  {aiPickLoading ? (
                    <Spinner className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Sparkles />
                  )}
                  <span>{aiPickLoading ? 'AI 挑标中...' : '开始 AI 挑标'}</span>
                </Button>
              </div>
            </div>

            {/* AI 挑标实时进度条 */}
            {aiPickLoading && aiPickProgress && (
              <div className="mt-3 rounded-md border border-primary-border bg-primary-soft px-3.5 py-3">
                <div
                  className="mb-2 flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="inline-flex min-w-0 flex-[1_1_240px] items-center gap-2 text-sm font-semibold text-primary-strong">
                    <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{aiPickProgress.message}</span>
                  </div>
                  <div className="inline-flex items-center gap-2.5 text-xs text-muted-foreground">
                    <span className="tabular-nums">
                      {Math.max(5, Math.min(99, Math.round(aiPickProgress.progress * 100)))}%
                      {aiPickProgress.elapsedSeconds > 0 ? ` · 已耗时 ${aiPickProgress.elapsedSeconds}s` : ''}
                    </span>
                    <Button
                      variant="soft"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelAiPick()}
                      disabled={Boolean(cancellingTaskMap['ai_pick'])}
                    >
                      {cancellingTaskMap['ai_pick'] ? '取消中...' : '取消挑标'}
                    </Button>
                  </div>
                </div>
                <Progress
                  aria-label="AI 挑标进度"
                  size="sm"
                  value={Math.max(5, Math.min(99, Math.round(aiPickProgress.progress * 100)))}
                />
              </div>
            )}

            {/* AI 挑标高匹配商机即时结果 */}
            {aiPickResult && (
              <div className="mt-3.5 border-t border-t-border pt-3.5">
                <Alert
                  variant={
                    (aiPickResult.failed_batches ?? 0) > 0 || (aiPickResult.warnings?.length ?? 0) > 0
                      ? 'warning'
                      : (aiPickResult.items?.length || 0) > 0
                        ? 'success'
                        : 'info'
                  }
                  className="mb-3"
                >
                  <Sparkles />
                  <AlertDescription>
                    本次共评估 <strong>{aiPickResult.scanned_count ?? 0}</strong> 条标讯，命中{' '}
                    <strong>{aiPickResult.matched_count ?? aiPickResult.items?.length ?? 0}</strong> 条高匹配商机
                    （阈值 ≥ {Math.round((aiPickResult.threshold ?? aiMatchThreshold) * 100)}%）
                    {((aiPickResult.warnings && aiPickResult.warnings.length > 0) ||
                      (aiPickResult.failed_batches ?? 0) > 0) && (
                      <div className="mt-1 text-xs text-warning-strong">
                        {aiPickResult.warnings && aiPickResult.warnings.length > 0
                          ? aiPickResult.warnings.join('；')
                          : `其中有 ${aiPickResult.failed_batches} 个评分批次调用 AI 失败，部分标讯未完成打分，建议稍后重试`}
                      </div>
                    )}
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setAiPickResult(null);
                        patchNewsSnapshot({ aiPickResult: null });
                      }}
                      className="text-inherit hover:not-disabled:bg-card/60 hover:not-disabled:text-inherit"
                    >
                      收起结果
                    </Button>
                  </AlertAction>
                </Alert>

                {aiPickResult.items && aiPickResult.items.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {aiPickResult.items.map((item) => {
                      const aiReason = getRelevanceReason(item);
                      const isConverting = convertingId === item.id;
                      return (
                        <Card
                          key={item.id}
                          className="flex-row flex-wrap items-start justify-between gap-3.5 border-l-3 border-l-success px-4 py-3.5 shadow-none md:py-3.5"
                        >
                          <div className="min-w-0 flex-[1_1_100%] md:flex-[1_1_360px]">
                            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                              <Badge
                                variant="success"
                                className="font-semibold tabular-nums"
                              >
                                <Sparkles /> AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                              </Badge>
                              {renderNoticeTypeBadge(item.notice_type)}
                              {item.area && <Badge variant="neutral">{item.area}</Badge>}
                              {item.budget && (
                                <Badge
                                  variant="warning"
                                  className="font-semibold tabular-nums"
                                >
                                  预算：{item.budget}
                                </Badge>
                              )}
                              {item.pub_date && (
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {item.pub_date}
                                </span>
                              )}
                            </div>

                            <Button
                              variant="link"
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                              className={NOTICE_TITLE_BUTTON_CLASS}
                            >
                              {item.title}
                            </Button>

                            {aiReason && (
                              <div className="mt-1.5 rounded-sm border border-success-border bg-success-soft px-2.5 py-1.5 text-xs leading-normal text-success-strong">
                                <strong>AI 推荐理由：</strong>
                                {aiReason}
                              </div>
                            )}

                            <div className="mt-1.5 flex flex-wrap gap-3 text-xs text-muted-foreground">
                              {item.purchaser && <span>采购人：{item.purchaser}</span>}
                              {item.tender_end_time && (
                                <span className="text-destructive">截止：{item.tender_end_time}</span>
                              )}
                              {item.source && <span>来源：{item.source}</span>}
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                            >
                              <Eye />
                              <span>详情</span>
                            </Button>
                            {canCreateProject && (
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                onClick={() => void handleConvertToProject(item, true)}
                                disabled={Boolean(convertingId)}
                              >
                                {isConverting ? (
                                  <Spinner className="size-3" aria-hidden="true" />
                                ) : (
                                  <FolderPlus />
                                )}
                                <span>{isConverting ? '立项中...' : '一键立项'}</span>
                              </Button>
                            )}
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            </CardContent>
          </Card>
        )}

        {/* 检索结果主体列表 */}
        <Card>
          <CardContent>
          <SectionHeader
            className="mb-3.5 border-b pb-3"
            icon={<Newspaper />}
            title="标讯公告列表"
            titleExtra={
              <Badge variant="neutral" className="tabular-nums">
                {searchQ.trim() || activeFilterCount > 0
                  ? libraryTotalCount !== null
                    ? `筛选命中 ${noticesTotal} 条 / 库内共 ${libraryTotalCount} 条`
                    : `筛选命中 ${noticesTotal} 条`
                  : `共 ${noticesTotal} 条`}
              </Badge>
            }
            actions={
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => void loadNotices()}
                disabled={noticesLoading}
              >
                <RefreshCw className={cn(noticesLoading && 'animate-spin')} />
                <span>刷新</span>
              </Button>
            }
          />

          {noticesLoading ? (
            <Empty size="lg" className="gap-2.5">
              <Spinner className="size-6 text-primary" aria-hidden="true" />
              <p className="text-sm text-muted-foreground">正在检索招投标公告...</p>
            </Empty>
          ) : noticesError && notices.length === 0 ? (
            <Empty size="lg">
              <EmptyHeader>
                <EmptyMedia>
                  <AlertTriangle className="size-8 text-destructive" />
                </EmptyMedia>
                <EmptyDescription className="text-destructive">{noticesError}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button variant="secondary" type="button" onClick={() => void loadNotices()}>
                  <RefreshCw />
                  <span>重试</span>
                </Button>
              </EmptyContent>
            </Empty>
          ) : notices.length === 0 ? (
            (searchQ.trim() || activeFilterCount > 0) ? (
              <Empty size="lg">
                <EmptyHeader className="max-w-130">
                  <EmptyMedia>
                    <Search className="size-9 text-muted-foreground/50" />
                  </EmptyMedia>
                  <EmptyTitle>当前筛选条件下暂无匹配标讯</EmptyTitle>
                  <EmptyDescription>
                    库内已保存 {libraryTotalCount ?? 0} 条共享标讯，可尝试清空筛选条件重新查看，或带着当前关键词前往「源头直采」实时查找官网最新公告。
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    variant="primary"
                    type="button"
                    onClick={handleSearchReset}
                  >
                    <RotateCcw />
                    <span>一键清空筛选</span>
                  </Button>
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => {
                      if (searchQ.trim()) {
                        setCrawlKeywords(searchQ.trim());
                      }
                      if (searchArea && regionList.some((r) => r.region === searchArea)) {
                        setCrawlerRegionFilter(searchArea);
                      }
                      setActiveTab('crawler');
                    }}
                  >
                    <Globe />
                    <span>去源头直采查找最新标讯</span>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <Empty size="lg">
                <EmptyHeader className="max-w-135">
                  <EmptyMedia>
                    <Newspaper className="size-9" />
                  </EmptyMedia>
                  <EmptyTitle className="text-lg">标讯库还是空的</EmptyTitle>
                  <EmptyDescription>
                    选择关注省市并填写 1~2 个核心业务词，系统会到官方招采平台查找最新公告并存入标讯库。
                  </EmptyDescription>
                </EmptyHeader>
                <Card size="sm" className="w-[min(620px,100%)] bg-muted/50 text-left shadow-none">
                  <CardContent>
                  <div
                    className="grid grid-cols-1 items-end gap-2.5 md:grid-cols-[160px_minmax(0,1fr)_auto]"
                  >
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="news-onboard-region" className="text-xs">
                        ① 关注地区
                      </Label>
                      <Select value={onboardRegion} onValueChange={setOnboardRegion}>
                        <SelectTrigger id="news-onboard-region">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">全国核心精选源</SelectItem>
                          {regionList.map((reg) => (
                            <SelectItem key={reg.region} value={reg.region}>
                              {reg.region}（{reg.source_count} 站）
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor="news-onboard-keywords" className="text-xs">
                        ② 核心业务关键词（可选）
                      </Label>
                      <Input
                        id="news-onboard-keywords"
                        type="text"
                        value={onboardKeywords}
                        onChange={(e) => setOnboardKeywords(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter' && !crawlingTarget && (catalog?.sources.length || 0) > 0) {
                            handleQuickOnboardCrawl();
                          }
                        }}
                        placeholder="如：智慧园区, 弱电, 医疗设备（留空查最新全部）"
                      />
                    </div>
                    <Button
                      variant="primary"
                      type="button"
                      onClick={handleQuickOnboardCrawl}
                      disabled={Boolean(crawlingTarget) || (catalog?.sources.length || 0) === 0}
                    >
                      <Zap />
                      <span>立即获取标讯</span>
                    </Button>
                  </div>
                  </CardContent>
                </Card>
                <EmptyContent>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setShowPortalNav(true)}
                  >
                    <Compass />
                    <span>官网直达导航</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => openPasteImportModal()}
                  >
                    <ClipboardPaste />
                    <span>粘贴网页公告导入</span>
                  </Button>
                </EmptyContent>
              </Empty>
            )
          ) : (
            <div className="flex flex-col gap-2.5">
              {notices.map((item) => {
                const isConverting = convertingId === item.id;
                const isConfirmDelete = confirmDeleteId === item.id;
                const isDeleting = deletingNoticeId === item.id;
                const aiReason = getRelevanceReason(item);
                return (
                  <Card
                    key={item.id}
                    className={cn('px-5 py-4 shadow-none transition-colors md:py-4', item.relevance_score >= 0.6 && 'border-l-3 border-l-success')}
                  >
                    <div
                      className="flex flex-wrap justify-between items-start gap-4"
                    >
                      <div className="min-w-0 flex-[1_1_100%] md:flex-[1_1_420px]">
                        {/* 元信息标签行 */}
                        <div
                          className="mb-2 flex flex-wrap items-center gap-1.5"
                        >
                          {renderNoticeTypeBadge(item.notice_type)}
                          {item.area && (
                            <Badge
                              variant={item.area !== '全国' ? 'primary' : 'neutral'}
                              className="font-semibold"
                            >
                              <MapPin /> {item.area}
                            </Badge>
                          )}
                          {item.relevance_score > 0 && (
                            <Badge
                              variant={item.relevance_score >= 0.6 ? 'success' : 'primary'}
                              className="font-semibold tabular-nums"
                            >
                              <Sparkles /> AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                            </Badge>
                          )}
                          {item.industry && (
                            <Badge variant="neutral">{item.industry}</Badge>
                          )}
                          {item.has_annex && (
                            <Badge variant="primary">
                              <Paperclip /> 含附件{item.file_urls?.length ? ` (${item.file_urls.length})` : ''}
                            </Badge>
                          )}
                          {item.pub_date && (
                            <span
                              className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums"
                            >
                              <Clock className="size-3" /> 发布：{item.pub_date}
                            </span>
                          )}
                        </div>

                        {/* 标题 */}
                        <div className="mb-2">
                          <Button
                            variant="link"
                            type="button"
                            onClick={() => void openNoticeDrawer(item)}
                            className={NOTICE_TITLE_BUTTON_CLASS}
                          >
                            {item.title}
                          </Button>
                        </div>

                        {/* 关键商务要素行 */}
                        <div
                          className={cn('flex flex-wrap items-center gap-2.5 text-xs', item.brief_text ? 'mb-2' : 'mb-0')}
                        >
                          {item.budget && (
                            <Badge
                              variant="warning"
                              className="font-semibold tabular-nums"
                            >
                              {item.budget_label ? `${item.budget_label}：` : '预算/限价：'}
                              {item.budget}
                            </Badge>
                          )}
                          {item.winning_amount && (
                            <Badge
                              variant="success"
                              className="font-semibold tabular-nums"
                            >
                              中标金额：{item.winning_amount}
                            </Badge>
                          )}
                          {item.tender_end_time && (
                            <span
                              className="inline-flex items-center gap-1 font-medium text-destructive tabular-nums"
                            >
                              <Clock className="size-3" /> 截止：{item.tender_end_time}
                            </span>
                          )}
                          {item.purchaser && (
                            <span
                              className="inline-flex items-center gap-1 text-body"
                            >
                              <Building2 className="size-3 text-muted-foreground/70" />
                              {item.purchaser}
                            </span>
                          )}
                          {item.project_code && (
                            <span
                              className="font-mono text-xs text-muted-foreground"
                            >
                              {item.project_code}
                            </span>
                          )}
                          {item.source && (
                            <span className="text-muted-foreground">
                              来源：{item.source}
                            </span>
                          )}
                        </div>

                        {aiReason && (
                          <div
                            className={cn('rounded-sm border border-success-border bg-success-soft px-2.5 py-1.5 text-xs leading-normal text-success-strong', item.brief_text ? 'mb-2' : 'mb-0')}
                          >
                            <strong>AI 推荐理由：</strong>
                            {aiReason}
                          </div>
                        )}

                        {item.brief_text && (
                          <div className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                            {item.brief_text}
                          </div>
                        )}
                      </div>

                      {/* 行级操作列（清晰主次层级） */}
                      <div
                        className="flex flex-row shrink-0 items-center gap-2 max-md:w-full max-md:flex-wrap max-md:justify-between max-md:border-t max-md:border-t-muted max-md:pt-2 md:flex-col md:items-end md:gap-1.5"
                      >
                        {/* 两组按钮各自不拆行：手机端放不下时第二组整体换到下一行 */}
                        <div className="flex flex-nowrap items-center gap-1.5">
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => void openNoticeDrawer(item)}
                          >
                            <Eye />
                            <span>公告详情</span>
                          </Button>

                          {canCreateProject && (
                            <Button
                              variant="soft"
                              size="sm"
                              type="button"
                              onClick={() => void handleConvertToProject(item, true)}
                              disabled={Boolean(convertingId)}
                            >
                              {isConverting ? (
                                <Spinner className="size-3.5" aria-hidden="true" />
                              ) : (
                                <FolderPlus />
                              )}
                              <span>{isConverting ? '立项中...' : '一键立项'}</span>
                            </Button>
                          )}
                        </div>

                        <div className="ml-auto flex flex-nowrap items-center gap-1">
                          {isPublicExternalUrl(item.url) && (
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() => openExternalUrl(item.url)}
                            >
                              <ExternalLink />
                              <span>查看官网原文</span>
                            </Button>
                          )}

                          {canManageNews && (
                            isConfirmDelete ? (
                              <div className="inline-flex items-center gap-1">
                                <Button
                                  variant="danger"
                                  size="sm"
                                  type="button"
                                  onClick={() => void handleDeleteNotice(item.id)}
                                  disabled={isDeleting}
                                >
                                  {isDeleting ? '删除中' : '确认删除'}
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  取消
                                </Button>
                              </div>
                            ) : (
                              <Tooltip content="删除该条标讯">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  type="button"
                                  onClick={() => setConfirmDeleteId(item.id)}
                                  aria-label="删除该条标讯"
                                  className="text-muted-foreground hover:not-disabled:text-muted-foreground"
                                >
                                  <Trash2 />
                                </Button>
                              </Tooltip>
                            )
                          )}
                        </div>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}

          {/* 底部分页器：无结果时不显示 */}
          {noticesTotal > 0 && (
            <PaginationBar
              className="mt-4 border-t pt-3.5"
              page={searchPage}
              totalPages={totalPages}
              onPageChange={handlePageChange}
              disabled={noticesLoading}
              pageSize={searchPageSize}
              pageSizeOptions={[10, 20, 50]}
              onPageSizeChange={handlePageSizeChange}
            />
          )}
          </CardContent>
        </Card>
      </div>
    );
  };

  // ========== Tab 2: 源头直采（按地区与关键词实时采集） ==========
  const renderCrawlerTab = () => {
    const sources = catalog?.sources || [];
    const hasCrawlKeyword = Boolean(crawlKeywords.trim() || crawlMustContain.trim());
    const selectedRegionSpec = regionList.find((r) => r.region === crawlerRegionFilter);
    const currentRegionLabel =
      crawlerRegionFilter === 'all'
        ? hasCrawlKeyword
          ? '全网智能优选核心检索源'
          : '全网核心精选源'
        : `${crawlerRegionFilter}（${selectedRegionSpec?.source_count || 0} 站）`;
    const isBusy = Boolean(crawlingTarget);

    const siteKwLow = siteSearchKeyword.trim().toLowerCase();
    const visibleRegions = (
      crawlerRegionFilter === 'all'
        ? regionList
        : regionList.filter((r) => r.region === crawlerRegionFilter)
    )
      .map((reg) => {
        const regSources = sources.filter((s) => {
          if ((s.region || '全国') !== reg.region) return false;
          if (siteOnlySearchable && !s.supports_keyword_search) return false;
          if (siteKwLow) {
            const hay = `${s.name} ${s.industry} ${s.region} ${s.origin}`.toLowerCase();
            if (!hay.includes(siteKwLow)) return false;
          }
          return true;
        });
        return { ...reg, filteredSources: regSources };
      })
      .filter((reg) => reg.filteredSources.length > 0);
    const filteredSiteTotal = visibleRegions.reduce((acc, r) => acc + r.filteredSources.length, 0);

    return (
      <div className="flex flex-col gap-4">
        {/* 顶部定向查找控制面板（聚焦 3 步快速查找，75 站网格默认收起） */}
        <Card>
          <CardContent>
          <SectionHeader
            className="mb-3"
            icon={<Globe />}
            title="源头直采 · 查找官网最新标讯"
            actions={
              <>
              {openBreakerCount > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void handleResetBreaker()}
                  disabled={resettingBreakerId === '__all__'}
                >
                  <RotateCcw />
                  <span>重试受限站点 ({openBreakerCount})</span>
                </Button>
              )}
              <Button
                variant="primary"
                type="button"
                onClick={() => void handleDirectCrawlRegion(crawlerRegionFilter, currentRegionLabel)}
                disabled={isBusy || sources.length === 0}
              >
                {crawlingTarget === `region:${crawlerRegionFilter}` ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Zap />
                )}
                <span>
                  {crawlingTarget === `region:${crawlerRegionFilter}` ? '正在查找最新标讯...' : '立即查找最新标讯'}
                </span>
              </Button>
              </>
            }
          />

          {/* 地区切换分段栏 */}
          <div className="mb-3.5 flex flex-wrap items-start gap-2.5">
            <span
              className="text-xs text-muted-foreground inline-flex items-center gap-1 pt-0.5 font-semibold md:pt-2"
            >
              <MapPin className="size-3.5 text-primary" />
              <span>选择地区</span>
            </span>
            <ToggleGroup
              type="single"
              variant="segmented"
              rovingFocus={false}
              aria-label="按地区筛选招采官网"
              value={crawlerRegionFilter}
              onValueChange={(next) => {
                // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                if (next) setCrawlerRegionFilter(next);
              }}
              className="max-md:w-full md:flex-1 md:flex-wrap"
            >
              <ToggleGroupItem value="all">
                <span>全部地区</span>
              </ToggleGroupItem>
              {regionList.map((reg) => (
                <ToggleGroupItem key={reg.region} value={reg.region}>
                  <span>{reg.region}</span>
                  <TabsCount>{reg.source_count}</TabsCount>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          {/* 关键词与查找时间范围 */}
          <div
            className="mb-2 grid grid-cols-1 items-end gap-3 md:grid-cols-[minmax(170px,210px)_minmax(0,1fr)_auto]"
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="news-crawl-lookback" className="text-xs">
                发布时间范围
              </Label>
              <Select value={String(crawlLookbackHours)} onValueChange={(v) => setCrawlLookbackHours(Number(v))}>
                <SelectTrigger id="news-crawl-lookback">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {spanOptions.map((sp) => (
                    <SelectItem key={sp.code} value={String(sp.hours)}>
                      {sp.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <Label htmlFor="news-crawl-keywords" className="text-xs font-semibold">
                  包含以下任一关键词
                </Label>
                <InfoTip content="支持站内搜索的官网按词查找，默认只保留标题或正文命中任一关键词的公告；留空则获取所选时间范围内的最新公告" />
              </div>
              <Input
                id="news-crawl-keywords"
                type="text"
                value={crawlKeywords}
                onChange={(e) => setCrawlKeywords(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' && !isBusy && sources.length > 0) {
                    void handleDirectCrawlRegion(crawlerRegionFilter, currentRegionLabel);
                  }
                }}
                placeholder="如：心理, 心理健康, 咨询服务（多个词用逗号或空格分隔，留空查最新全部）"
              />
            </div>

            <Button
              variant="secondary"
              type="button"
              onClick={() => setShowAdvCrawl((prev) => !prev)}
              aria-expanded={showAdvCrawl}
              className="max-md:w-full max-md:justify-center"
            >
              {showAdvCrawl ? <ChevronUp /> : <ChevronDown />}
              <span>{showAdvCrawl ? '收起高级筛选与查找设置' : '展开高级筛选与查找设置'}</span>
              {(crawlMustContain.trim() || crawlExclude.trim() || crawlKeepUnmatched) && !showAdvCrawl && (
                <Badge variant="primary" size="sm">
                  已设条件
                </Badge>
              )}
            </Button>
          </div>

          {showAdvCrawl && (
            <div
              className="mt-1 flex flex-col gap-3 rounded-md border bg-muted/50 px-3.5 py-3"
            >
              <div
                className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,186px),1fr))]"
              >
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="news-crawl-must" className="text-xs">
                    必须同时包含（可选）
                  </Label>
                  <Input
                    id="news-crawl-must"
                    type="text"
                    value={crawlMustContain}
                    onChange={(e) => setCrawlMustContain(e.target.value)}
                    placeholder="逗号分隔，公告须同时包含全部词"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="news-crawl-exclude" className="text-xs">
                    排除以下关键词（可选）
                  </Label>
                  <Input
                    id="news-crawl-exclude"
                    type="text"
                    value={crawlExclude}
                    onChange={(e) => setCrawlExclude(e.target.value)}
                    placeholder="如：流标, 废标, 更正"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="news-crawl-depth" className="text-xs">
                    查找深度
                  </Label>
                  <Select value={String(crawlMaxPages)} onValueChange={(v) => setCrawlMaxPages(Number(v))}>
                    <SelectTrigger id="news-crawl-depth">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {DEPTH_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={String(opt.value)}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="news-crawl-pace" className="text-xs">
                    访问节奏
                  </Label>
                  <Select value={crawlPace} onValueChange={setCrawlPace}>
                    <SelectTrigger id="news-crawl-pace">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PACE_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {/* 宽松保留开关（默认关闭，保持严格关键词过滤） */}
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-t border-t-border pt-2.5"
              >
                <Label className="cursor-pointer gap-2 text-foreground">
                  <Checkbox
                    checked={crawlKeepUnmatched}
                    onCheckedChange={(v) => setCrawlKeepUnmatched(v === true)}
                  />
                  <span>同时保留未命中关键词的同批次公告（仅将命中项置顶）</span>
                </Label>
              </div>
            </div>
          )}
          </CardContent>
        </Card>

        {/* 跨站并发采集实时进度卡片 */}
        {crawlProgress && (() => {
          const pct = Math.min(
            100,
            Math.round(
              (crawlProgress.completedSources / Math.max(1, crawlProgress.totalSources)) * 100,
            ),
          );
          return (
            <Card className="relative overflow-hidden">
              <div className="absolute inset-y-0 left-0 w-0.75 bg-primary" aria-hidden="true" />
              <CardContent>
              <SectionHeader
                className="mb-3"
                icon={<Spinner aria-hidden="true" />}
                title={`正在查找最新标讯：${crawlProgress.targetLabel}`}
                actions={
                  <>
                    <Badge variant="primary" className="font-semibold tabular-nums">
                      已完成 {crawlProgress.completedSources} / {crawlProgress.totalSources} 个站点
                    </Badge>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelCrawlWait()}
                      disabled={Boolean(cancellingTaskMap['crawl'])}
                    >
                      <X />
                      <span>{cancellingTaskMap['crawl'] ? '停止中...' : '停止查找'}</span>
                    </Button>
                  </>
                }
              />

              {/* 进度条 */}
              <Progress
                aria-label="查找进度"
                size="sm"
                className="mb-3"
                value={Math.max(pct, crawlProgress.completedSources > 0 ? pct : 6)}
              />

              {/* 各站点实时完成状态胶囊 */}
              {crawlProgress.items.length > 0 ? (
                <div
                  className="flex max-h-55 flex-wrap gap-1.5 overflow-y-auto pt-0.5"
                >
                  {crawlProgress.items.map((it) => (
                    <Tooltip key={it.source_id} content={it.message || it.site}>
                      <Badge variant={CRAWL_ITEM_STATUS_TONE[it.status]} className="tabular-nums">
                        {it.status === 'running' && <Spinner aria-hidden="true" />}
                        <span>{formatCrawlCapsuleLabel(it)}</span>
                      </Badge>
                    </Tooltip>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">正在连接招采站点拉取公告，首个站点响应后将实时展示进度...</div>
              )}
              </CardContent>
            </Card>
          );
        })()}

        {/* 查找结果汇总与即时预览 */}
        {crawlReport && (() => {
          const reportResults = crawlReport.data.results || [];
          const previewResults = reportResults.slice(0, 15);
          const duplicatesSkipped = crawlReport.data.duplicates_skipped ?? 0;
          const isAllDedupFallback = previewResults.length === 0 && duplicatesSkipped > 0;
          // 严禁在全去重时拿 Tab 1 内存里带旧筛选的 notices 充数，防止跨关键词/跨地区串台
          const displayResults = previewResults;
          const primaryCrawlKw = extractPrimarySearchKeyword(crawlReport.usedKeywords);
          const manualPortals = crawlReport.data.manual_portal_sites || [];
          const blockedSites = crawlReport.data.blocked_sites || [];
          const errorSites = crawlReport.data.errors || [];
          const kwMatchedCount =
            crawlReport.data.keyword_matched_count ?? crawlReport.data.after_filter ?? reportResults.length;
          const showNoKeywordHitInfo =
            Boolean(crawlReport.usedKeywords) && kwMatchedCount === 0 && reportResults.length > 0;
          const savedCount = crawlReport.data.saved_count ?? 0;

          const skippedSiteNotices: Array<{
            kind: 'blocked' | 'manual' | 'error';
            entry: DirectCrawlSiteNotice;
          }> = [
            ...blockedSites.map((entry) => ({ kind: 'blocked' as const, entry })),
            ...manualPortals.map((entry) => ({ kind: 'manual' as const, entry })),
            ...errorSites.map((entry) => ({ kind: 'error' as const, entry })),
          ];

          const renderCollapsedSiteNotices = () => {
            if (skippedSiteNotices.length === 0) return null;
            const kindMeta = {
              blocked: {
                label: '需官网验证',
                tone: 'warning' as Tone,
                icon: <ShieldAlert />,
              },
              manual: {
                label: '需官网浏览',
                tone: 'primary' as Tone,
                icon: <Compass />,
              },
              error: {
                label: '暂不可达',
                tone: 'danger' as Tone,
                icon: <AlertTriangle />,
              },
            };

            return (
              <Collapsible className="mt-3 overflow-hidden rounded-sm border bg-muted/50">
                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-auto min-h-9 w-full flex-wrap justify-between gap-2.5 rounded-none px-3 py-2.5 text-left text-xs text-body whitespace-normal hover:not-disabled:bg-muted hover:not-disabled:text-body [&[data-state=open]_.collapse-chevron]:rotate-180"
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <ShieldAlert className="size-3.5 text-warning" />
                      <span>{skippedSiteNotices.length} 个站点需手动查看</span>
                    </span>
                    <span className="flex flex-wrap items-center gap-1.5">
                      {blockedSites.length > 0 && (
                        <Badge variant="warning">需官网验证 {blockedSites.length}</Badge>
                      )}
                      {manualPortals.length > 0 && (
                        <Badge variant="primary">需官网浏览 {manualPortals.length}</Badge>
                      )}
                      {errorSites.length > 0 && (
                        <Badge variant="danger">暂不可达 {errorSites.length}</Badge>
                      )}
                      <ChevronDown className="collapse-chevron size-3.5 text-muted-foreground transition-transform" />
                    </span>
                  </Button>
                </CollapsibleTrigger>

                <CollapsibleContent
                  className="flex flex-col gap-1.5 border-t bg-card px-2.5 pt-2 pb-2.5"
                >
                  {skippedSiteNotices.map(({ kind, entry }, idx) => {
                    const meta = kindMeta[kind];
                    const kwSearchUrl =
                      crawlReport.usedKeywords && isPublicExternalUrl(entry.search_url)
                        ? entry.search_url!
                        : '';
                    const targetUrl = kwSearchUrl || resolveSiteHomeUrl(entry);
                    const friendlyMsg = formatFriendlySiteNoticeReason(
                      kind,
                      entry.reason || entry.error || '',
                    );
                    return (
                      <div
                        className="flex flex-wrap justify-between items-center gap-2.5 rounded-sm border bg-muted/50 px-2.5 py-2 text-xs text-body"
                        key={`${kind}-${entry.source_id || idx}`}
                      >
                        <div
                          className="flex min-w-55 flex-1 flex-wrap items-center gap-2 leading-normal"
                        >
                          <Badge variant={meta.tone}>
                            {meta.icon}
                            <span>{meta.label}</span>
                          </Badge>
                          <strong className="text-foreground">
                            {entry.site || entry.source_id || '目标站点'}
                          </strong>
                          {friendlyMsg && (
                            <span className="text-xs text-muted-foreground">
                              {friendlyMsg}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 flex-wrap gap-1.5">
                          {targetUrl && (
                            <Tooltip
                              content={
                                kwSearchUrl
                                  ? `带关键词「${crawlReport.usedKeywords}」直达官网搜索结果页`
                                  : '打开招采官网查看'
                              }
                            >
                              <Button
                                variant={kwSearchUrl ? 'soft' : 'secondary'}
                                size="sm"
                                type="button"
                                onClick={() => openExternalUrl(targetUrl)}
                              >
                                <span>{kwSearchUrl ? '带词直达官网' : '打开官网'}</span>
                                <ExternalLink className="size-3" />
                              </Button>
                            </Tooltip>
                          )}
                          <Button
                            variant="soft"
                            size="sm"
                            type="button"
                            onClick={() => openPasteImportModal(entry.source_id)}
                          >
                            <ClipboardPaste />
                            <span>粘贴公告导入</span>
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </CollapsibleContent>
              </Collapsible>
            );
          };

          return (
            <div className="flex flex-col gap-3">
              <Card className="relative overflow-hidden">
                <div className="absolute inset-y-0 left-0 w-0.75 bg-primary" aria-hidden="true" />
                <CardContent>
                <SectionHeader
                  className="mb-3.5"
                  icon={<CheckCircle2 />}
                  title={`查找结果：${crawlReport.targetLabel}`}
                  titleExtra={
                    crawlReport.data.crawled_at ? (
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {new Date(crawlReport.data.crawled_at).toLocaleTimeString()}
                      </span>
                    ) : undefined
                  }
                  actions={
                    <>
                    <Button
                      variant="soft"
                      size="sm"
                      type="button"
                      onClick={() =>
                        handleJumpToNoticesWithCrawlFilter(
                          crawlReport.usedKeywords,
                          crawlReport.usedRegion,
                        )
                      }
                    >
                      <span>
                        {primaryCrawlKw || crawlReport.usedRegion
                          ? '去标讯库查看（带入本次筛选）'
                          : '去标讯库查看全部'}
                      </span>
                      <ArrowRight />
                    </Button>
                    <Tooltip content="关闭结果" wrapperClassName="shrink-0">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        type="button"
                        onClick={() => {
                          setCrawlReport(null);
                          patchNewsSnapshot({ crawlReport: null });
                        }}
                        aria-label="关闭结果"
                      >
                        <X />
                      </Button>
                    </Tooltip>
                    </>
                  }
                />

                {/* 4 张纯白人因 KPI 指标卡 */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <KpiCard label="本次扫描条数" value={crawlReport.data.total_crawled ?? 0} />
                  <KpiCard
                    tone="primary"
                    valueTone="primary"
                    label={crawlReport.usedKeywords ? '关键词命中条数' : '有效可用条数'}
                    value={crawlReport.usedKeywords ? kwMatchedCount : (crawlReport.data.after_filter ?? reportResults.length)}
                  />
                  <KpiCard
                    tone="success"
                    valueTone={savedCount > 0 ? 'success' : undefined}
                    label="新增入库条数"
                    value={savedCount}
                  />
                  <KpiCard valueTone="neutral" label="库内已有跳过" value={duplicatesSkipped} />
                </div>

                {isAllDedupFallback && (
                  <Alert variant="info" className="mt-3">
                    <Info />
                    <AlertDescription>本次查到的标讯均已在库中，没有新增。</AlertDescription>
                  </Alert>
                )}

                {showNoKeywordHitInfo && (
                  <Alert variant="info" className="mt-3">
                    <AlertDescription>
                      未命中「{crawlReport.usedKeywords}」；因开启了「同时保留未命中关键词的同批次公告」，已保留同批次 {reportResults.length} 条最新公告。
                    </AlertDescription>
                  </Alert>
                )}

                {Boolean(crawlReport.usedKeywords) && kwMatchedCount === 0 && reportResults.length === 0 && !isAllDedupFallback && (
                  <Alert variant="info" className="mt-3">
                    <Info />
                    <AlertDescription>
                      本次扫描 {crawlReport.data.total_crawled ?? 0} 条公告，未发现包含「{crawlReport.usedKeywords}」的标讯（已自动剔除无关公告）。可适当放宽「发布时间范围」、精简关键词，或切换地区查看。
                    </AlertDescription>
                  </Alert>
                )}

                {renderCollapsedSiteNotices()}
                </CardContent>
              </Card>

              {/* 结果下方直接预览本次新查到的标讯 */}
              {displayResults.length > 0 && (
                <Card>
                  <CardContent className="flex flex-col gap-4">
                  <SectionHeader
                    as="h4"
                    className="border-b pb-3"
                    title={`本次新查到的标讯（展示前 ${previewResults.length} 条 / 共 ${reportResults.length} 条）`}
                  />

                  <div className="flex flex-col gap-2">
                    {displayResults.map((item, idx) => {
                      const isHit = item.extra_meta?.keyword_hit === true;
                      const isConverting = Boolean(item.id && convertingId === item.id);
                      return (
                        <Card
                          key={item.id || `${item.url}-${idx}`}
                          className={cn('flex-row flex-wrap items-start justify-between gap-3.5 px-4 py-3.5 shadow-none md:py-3.5', isHit && 'border-l-3 border-l-success')}
                        >
                          <div className="min-w-0 flex-[1_1_300px]">
                            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                              {renderNoticeTypeBadge(item.notice_type)}
                              {isHit && (
                                <Badge variant="success">命中关键词</Badge>
                              )}
                              {item.area && (
                                <Badge variant="neutral">{item.area}</Badge>
                              )}
                              {item.budget && (
                                <Badge
                                  variant="warning"
                                  className="font-semibold tabular-nums"
                                >
                                  {item.budget_label ? `${item.budget_label}：` : '预算：'}
                                  {item.budget}
                                </Badge>
                              )}
                              {item.pub_date && (
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {item.pub_date}
                                </span>
                              )}
                            </div>

                            <Button
                              variant="link"
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                              className={NOTICE_TITLE_BUTTON_CLASS}
                            >
                              {item.title}
                            </Button>

                            <div
                              className="mt-1.5 flex flex-wrap gap-3 text-xs text-muted-foreground"
                            >
                              {item.source && <span>来源：{item.source}</span>}
                              {item.purchaser && <span>采购人：{item.purchaser}</span>}
                              {item.tender_end_time && (
                                <span className="text-destructive tabular-nums">
                                  截止：{item.tender_end_time}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                            >
                              <Eye />
                              <span>详情</span>
                            </Button>
                            {item.id && canCreateProject && (
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                onClick={() => void handleConvertToProject(item, true)}
                                disabled={Boolean(convertingId)}
                              >
                                {isConverting ? (
                                  <Spinner className="size-3" aria-hidden="true" />
                                ) : (
                                  <FolderPlus />
                                )}
                                <span>{isConverting ? '立项中...' : '一键立项'}</span>
                              </Button>
                            )}
                            {isPublicExternalUrl(item.url) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => openExternalUrl(item.url)}
                              >
                                <span>查看官网原文</span>
                                <ExternalLink />
                              </Button>
                            )}
                          </div>
                        </Card>
                      );
                    })}
                  </div>
                  </CardContent>
                </Card>
              )}
            </div>
          );
        })()}

        {/* 已接入招采站点状态汇总条 + 按地区分组明细 */}
        {catalogLoading && !catalog ? (
          <Empty size="lg" className="gap-2.5 border bg-card shadow-xs">
            <Spinner className="size-6 text-primary" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">正在加载官方招采站点目录...</p>
          </Empty>
        ) : (
          <div className="flex flex-col gap-3">
            <Card size="sm">
              <CardContent className="flex flex-col gap-2.5">
              <SectionHeader
                icon={<Globe />}
                title={<span className="text-sm">已接入招采站点状态</span>}
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setShowSiteStatusGrid((prev) => !prev)}
                    aria-expanded={showSiteStatusGrid}
                  >
                    {showSiteStatusGrid ? <ChevronUp /> : <ChevronDown />}
                    <span>
                      {showSiteStatusGrid ? '收起站点明细' : '展开站点明细'}
                    </span>
                  </Button>
                }
                meta={
                  openBreakerCount > 0 ? (
                    <Badge variant="danger">
                      暂时受限 {openBreakerCount} 站
                    </Badge>
                  ) : undefined
                }
              />

              {showSiteStatusGrid && (
                <div
                  className="flex flex-wrap items-center gap-2.5 border-t pt-2.5"
                >
                  <InputGroup size="sm" className="max-w-full flex-[1_1_100%] md:max-w-90 md:flex-[1_1_240px]">
                    <InputGroupAddon>
                      <Search />
                    </InputGroupAddon>
                    <InputGroupInput
                      type="text"
                      value={siteSearchKeyword}
                      onChange={(e) => setSiteSearchKeyword(e.target.value)}
                      placeholder="快速筛选站点名称、地区或行业（如：北京、心理、广东）..."
                    />
                    {siteSearchKeyword && (
                      <InputGroupAddon align="inline-end">
                        <InputGroupButton
                          size="icon-xs"
                          aria-label="清空站点筛选"
                          onClick={() => setSiteSearchKeyword('')}
                        >
                          <X />
                        </InputGroupButton>
                      </InputGroupAddon>
                    )}
                  </InputGroup>

                  <Label
                    className={cn('cursor-pointer gap-1.5 text-xs', siteOnlySearchable ? 'font-semibold text-primary-strong' : 'font-normal text-body')}
                  >
                    <Checkbox
                      checked={siteOnlySearchable}
                      onCheckedChange={(v) => setSiteOnlySearchable(v === true)}
                    />
                    <span>仅看支持站内搜索 ({searchableSourceCount})</span>
                  </Label>

                  <span className="text-xs text-muted-foreground ml-auto">
                    当前显示 {filteredSiteTotal} / {sources.length} 站
                    {crawlerRegionFilter !== 'all' ? `（地区：${crawlerRegionFilter}）` : ''}
                  </span>
                </div>
              )}
              </CardContent>
            </Card>

            {showSiteStatusGrid && visibleRegions.length === 0 && (
              <Empty className="border bg-card py-8 shadow-xs">
                <EmptyDescription>
                  当前筛选条件下暂无匹配站点，请清除搜索词或在「选择地区」中切换地区。
                </EmptyDescription>
              </Empty>
            )}

            {showSiteStatusGrid &&
              visibleRegions.map((reg) => {
                const regSources = reg.filteredSources;
                const searchableInReg = regSources.filter((s) => s.supports_keyword_search).length;
                return (
                  <Card key={reg.region}>
                    <CardContent>
                    <SectionHeader
                      as="h4"
                      className="mb-3.5"
                      icon={<MapPin />}
                      title={reg.region}
                      titleExtra={
                        <>
                          <Badge variant="neutral">{regSources.length} 个站点</Badge>
                          {searchableInReg > 0 && (
                            <Badge variant="primary">
                              支持站内搜索 {searchableInReg} 站
                            </Badge>
                          )}
                        </>
                      }
                      actions={
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={() =>
                          void handleDirectCrawlRegion(reg.region, `${reg.region}（${reg.source_count} 站）`)
                        }
                        disabled={isBusy}
                      >
                        {crawlingTarget === `region:${reg.region}` ? (
                          <Spinner className="size-3.5" aria-hidden="true" />
                        ) : (
                          <Play />
                        )}
                        <span>查找{reg.region}全部站点</span>
                      </Button>
                      }
                    />

                    <div
                      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3"
                    >
                      {regSources.map((src) => {
                        const breakerOpen = Boolean(src.breaker?.circuit_open);
                        const isCrawlingThis = crawlingTarget === src.id;
                        return (
                          <Card
                            key={src.id}
                            className={cn('justify-between gap-2.5 px-4 py-3.5 shadow-none md:py-3.5', breakerOpen ? 'border-destructive-border' : 'border-border')}
                          >
                            <div>
                              <div className="flex justify-between items-start gap-2">
                                <div className="text-sm leading-snug font-semibold text-foreground">
                                  {src.name}
                                </div>
                                {breakerOpen && (
                                  <Badge variant="danger" className="shrink-0">
                                    访问受限
                                  </Badge>
                                )}
                              </div>

                              <div className="mt-2 flex flex-wrap gap-1.5">
                                <Badge variant="neutral">{src.industry}</Badge>
                                {src.supports_keyword_search && (
                                  <Badge variant="success">支持站内搜索</Badge>
                                )}
                              </div>

                              <div
                                className="mt-2 text-xs leading-normal text-muted-foreground"
                              >
                                栏目：{src.channels.slice(0, 4).map((c) => c.name).join(' / ')}
                                {src.channels.length > 4 ? ` 等 ${src.channels.length} 项` : ''}
                              </div>

                              {breakerOpen && (
                                <Alert variant="danger" size="sm" className="mt-2.5">
                                  <AlertTitle>
                                    该站点暂时访问受限（预计 {formatOpenUntil(src.breaker?.open_until)} 自动恢复）
                                  </AlertTitle>
                                  <AlertDescription className="opacity-90">
                                    建议稍后重试，或点击下方「打开官网」直接浏览最新公告。
                                  </AlertDescription>
                                  <AlertAction>
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      type="button"
                                      onClick={() => void handleResetBreaker(src.id)}
                                      disabled={resettingBreakerId === src.id}
                                    >
                                      {resettingBreakerId === src.id ? '连接中...' : '重新连接'}
                                    </Button>
                                  </AlertAction>
                                </Alert>
                              )}
                            </div>

                            <div
                              className="flex flex-wrap justify-between items-center gap-2 border-t border-t-muted pt-2.5"
                            >
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => openExternalUrl(src.home_url || src.origin)}
                              >
                                <span>打开官网</span>
                                <ExternalLink />
                              </Button>
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                onClick={() => void handleDirectCrawlSource(src)}
                                disabled={isBusy}
                              >
                                {isCrawlingThis ? (
                                  <Spinner className="size-3" aria-hidden="true" />
                                ) : (
                                  <Play />
                                )}
                                <span>{isCrawlingThis ? '查找中...' : '立即查找此站'}</span>
                              </Button>
                            </div>
                          </Card>
                        );
                      })}
                    </div>
                    </CardContent>
                  </Card>
                );
              })}
          </div>
        )}
      </div>
    );
  };

  // ========== Tab 3: 今日热点/商机 ==========
  const renderTodayHotTab = () => (
    <div className="flex flex-col gap-4">
      {/* 列表容器与操作栏（统一使用顶部分段筛选 + 计数，避免与大指标卡重复） */}
      <Card>
        <CardContent>
        <div
          className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3.5 border-b pb-3"
        >
          <div className="flex max-w-full flex-wrap items-center gap-2.5">
            <ToggleGroup
              type="single"
              variant="segmented"
              rovingFocus={false}
              aria-label="今日热点分类筛选"
              value={hotCategory}
              onValueChange={(next) => {
                // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                if (next) setHotCategory(next as HotCategory);
              }}
            >
              {(
                [
                  { key: 'all' as HotCategory, label: '全部', count: hotStats.all_count, icon: <Newspaper /> },
                  { key: 'hot' as HotCategory, label: '热点', count: hotStats.hot_count, icon: <Flame /> },
                  { key: 'business' as HotCategory, label: '商机', count: hotStats.business_count, icon: <Briefcase /> },
                ] as const
              ).map((cat) => (
                <ToggleGroupItem key={cat.key} value={cat.key}>
                  {cat.icon}
                  <span>{cat.label}</span>
                  <TabsCount>{cat.count}</TabsCount>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          <Tooltip content="在后台运行全部已启用的监控任务并更新今日热点，需要一些时间">
            <Button
              variant="primary"
              size="sm"
              type="button"
              onClick={() => void handleRefreshHot()}
              disabled={hotRefreshing}
            >
              {hotRefreshing ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : (
                <Zap />
              )}
              <span>
                {hotRefreshing
                  ? `刷新中${hotRefreshProgress ? ` ${Math.max(5, Math.min(99, Math.round(hotRefreshProgress.progress * 100)))}%` : '...'}`
                  : '运行监控并刷新'}
              </span>
            </Button>
          </Tooltip>
        </div>

        {/* 今日热点异步刷新实时进度条 */}
        {hotRefreshing && hotRefreshProgress && (
          <div className="mb-3.5 rounded-md border border-primary-border bg-primary-soft px-3.5 py-2.5">
            <div
              className="mb-2 flex flex-wrap items-center justify-between gap-2.5"
            >
              <div
                className="inline-flex min-w-0 flex-[1_1_240px] items-center gap-2 text-xs font-semibold text-primary-strong"
              >
                <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{hotRefreshProgress.message}</span>
              </div>
              <div
                className="inline-flex items-center gap-2.5 text-xs text-muted-foreground"
              >
                <span className="font-semibold tabular-nums">
                  {Math.max(5, Math.min(99, Math.round(hotRefreshProgress.progress * 100)))}%
                  {hotRefreshProgress.elapsedSeconds > 0
                    ? ` · 已耗时 ${hotRefreshProgress.elapsedSeconds}s`
                    : ''}
                </span>
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => void handleCancelHotRefresh()}
                  disabled={Boolean(cancellingTaskMap['hot_refresh'])}
                >
                  {cancellingTaskMap['hot_refresh'] ? '取消中...' : '取消'}
                </Button>
              </div>
            </div>
            <Progress
              aria-label="今日热点刷新进度"
              size="sm"
              value={Math.max(5, Math.min(99, Math.round(hotRefreshProgress.progress * 100)))}
            />
          </div>
        )}

        {hotLoading ? (
          <Empty size="lg" className="gap-2.5">
            <Spinner className="size-6 text-primary" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">正在加载今日热点与商机...</p>
          </Empty>
        ) : hotError && hotItems.length === 0 ? (
          <Empty size="lg">
            <EmptyHeader>
              <EmptyMedia>
                <AlertTriangle className="size-7 text-destructive" />
              </EmptyMedia>
              <EmptyDescription className="text-destructive">{hotError}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="secondary" type="button" onClick={() => void loadTodayHot()}>
                <RefreshCw />
                <span>重试</span>
              </Button>
            </EmptyContent>
          </Empty>
        ) : hotItems.length === 0 ? (
          <Empty size="lg">
            <EmptyHeader className="max-w-130">
              <EmptyMedia>
                <TrendingUp className="size-9 text-muted-foreground/50" />
              </EmptyMedia>
              <EmptyTitle>
                {hotCategory === 'all'
                  ? '今日暂无热点与商机数据'
                  : `今日暂无「${hotCategory === 'hot' ? '热点' : '商机'}」分类数据`}
              </EmptyTitle>
              <EmptyDescription>
                可点击「运行监控并刷新」同步最新招标信息，或前往「源头直采」按地区与关键词查找。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                variant="secondary"
                type="button"
                onClick={() => setActiveTab('crawler')}
              >
                <Globe />
                <span>前往源头直采</span>
              </Button>
              {hotCategory !== 'all' && (
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => setHotCategory('all')}
                >
                  <span>查看全部今日标讯</span>
                </Button>
              )}
            </EmptyContent>
          </Empty>
        ) : (
          <div className="flex flex-col gap-2.5">
            {hotStats.total > hotItems.length && (
              <div className="text-xs text-muted-foreground">
                按关注等级显示前 {hotItems.length} 条，其余 {hotStats.total - hotItems.length} 条可在「标讯库」中筛选查看
              </div>
            )}
            {hotItems.map((item, idx) => {
              const isConverting = convertingId === item.id;
              const snippet = item.brief_text || item.content || '';
              const accentClass = item.is_hot
                ? 'bg-destructive'
                : item.category === 'business'
                  ? 'bg-primary'
                  : 'bg-input';
              return (
                <Card
                  key={item.id || idx}
                  className="relative overflow-hidden px-4 py-4 shadow-none md:px-5 md:py-4"
                >
                  <div className={cn('absolute inset-y-0 left-0 w-0.75', accentClass)} aria-hidden="true" />

                  <div className="flex flex-wrap justify-between items-start gap-4">
                    <div className="min-w-0 flex-[1_1_100%] md:flex-[1_1_420px]">
                      <div className="mb-2 flex flex-wrap items-center gap-1.5">
                        <span
                          className="text-xs font-semibold text-muted-foreground tabular-nums"
                        >
                          #{idx + 1}
                        </span>
                        {getCategoryBadge(item.category)}
                        {item.notice_type && renderNoticeTypeBadge(item.notice_type)}
                        {/* 地区与行业一组：放不下时一起换到下一行，不会只剩一个徽章单独成行 */}
                        {(item.area || item.industry) && (
                          <span className="inline-flex flex-nowrap items-center gap-1.5">
                            {item.area && (
                              <Badge
                                variant={item.area !== '全国' ? 'primary' : 'neutral'}
                                className="font-semibold"
                              >
                                <MapPin /> {item.area}
                              </Badge>
                            )}
                            {item.industry && (
                              <Badge variant="neutral">{item.industry}</Badge>
                            )}
                          </span>
                        )}
                      </div>

                      <div className="mb-2">
                        <Button
                          variant="link"
                          type="button"
                          onClick={() => void openNoticeDrawer(item)}
                          className={NOTICE_TITLE_BUTTON_CLASS}
                        >
                          {item.title}
                        </Button>
                      </div>

                      {(item.budget || item.purchaser || item.tender_end_time) && (
                        <div className="mb-2 flex flex-wrap items-center gap-2.5 text-xs">
                          {item.budget && (
                            <Badge
                              variant="warning"
                              className="font-semibold tabular-nums"
                            >
                              预算：{item.budget}
                            </Badge>
                          )}
                          {item.purchaser && (
                            <span className="inline-flex items-center gap-1 text-body">
                              <Building2 className="size-3 text-muted-foreground/70" />
                              {item.purchaser}
                            </span>
                          )}
                          {item.tender_end_time && (
                            <span
                              className="inline-flex items-center gap-1 font-medium text-destructive tabular-nums"
                            >
                              <Clock className="size-3" /> 截止：{item.tender_end_time}
                            </span>
                          )}
                        </div>
                      )}

                      {snippet && (
                        <div className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                          {snippet.substring(0, 180)}
                          {snippet.length > 180 ? '...' : ''}
                        </div>
                      )}

                      <div
                        className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums"
                      >
                        {item.pub_date && (
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3" /> {item.pub_date}
                          </span>
                        )}
                        {item.source && (
                          <span>来源：{item.source.length > 26 ? `${item.source.substring(0, 26)}...` : item.source}</span>
                        )}
                        {item.relevance_score > 0 && (
                          <span className="text-muted-foreground">
                            AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 flex-row items-center gap-2.5 max-md:w-full max-md:flex-wrap max-md:justify-between max-md:border-t max-md:border-t-muted max-md:pt-2 md:flex-col md:items-end"
                    >
                      {(() => {
                        const hotMeta = getHotLevelMeta(item.hot_score || 0);
                        return (
                          <div className="flex flex-col items-start gap-1 text-left md:items-end md:text-right">
                            <Tooltip
                              content={`关注等级按关键词命中与 AI 匹配综合评分（综合分 ${(item.hot_score || 0).toFixed(2)}，关键词分 ${(item.keyword_score || 0).toFixed(1)}）`}
                            >
                              <Badge variant={hotMeta.tone} className="font-semibold">
                                {hotMeta.label}
                              </Badge>
                            </Tooltip>
                          </div>
                        );
                      })()}

                      {/* 按钮组不拆行：手机端放不下时整组换到关注等级下一行 */}
                      <div className="ml-auto flex flex-nowrap items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void openNoticeDrawer(item)}
                        >
                          <Eye />
                          <span>详情</span>
                        </Button>
                        {canCreateProject && (
                          <Button
                            variant="soft"
                            size="sm"
                            type="button"
                            onClick={() => void handleConvertToProject(item, true)}
                            disabled={Boolean(convertingId)}
                          >
                            {isConverting ? (
                              <Spinner className="size-3" aria-hidden="true" />
                            ) : (
                              <FolderPlus />
                            )}
                            <span>{isConverting ? '立项中...' : '一键立项'}</span>
                          </Button>
                        )}
                        {isPublicExternalUrl(item.url) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => openExternalUrl(item.url)}
                          >
                            <ExternalLink />
                            <span>查看官网原文</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
        </CardContent>
      </Card>
    </div>
  );

  // ========== Tab 4: 定时监控任务 ==========
  const renderTasksTab = () => {
    const profilePreview = companyProfile.trim()
      ? `${companyProfile.trim().slice(0, 42)}${companyProfile.trim().length > 42 ? '…' : ''}`
      : '未填写（可在展开后补充主营业务与资质偏好）';
    const taskAdvancedCount =
      (newTaskMustContain.trim() ? 1 : 0) +
      (newTaskExclude.trim() ? 1 : 0) +
      (newTaskSources.length > 0 ? 1 : 0) +
      (newTaskCustomSites.trim() ? 1 : 0) +
      (newTaskWebhook.trim() ? 1 : 0);

    return (
    <div className="flex flex-col gap-4">
      {/* 企业画像配置（默认收起为单行摘要条，按需展开编辑，与标讯库 AI 挑标共享配置） */}
      <Card size={showProfileCard ? 'default' : 'sm'}>
        <CardContent>
        {showProfileCard ? (
          <>
            <SectionHeader
              className="mb-2.5"
              icon={<Sparkles />}
              title={<label htmlFor="news-task-profile">企业画像</label>}
              actions={
                <>
                  <div className="inline-flex items-center gap-2">
                    <Label htmlFor="news-task-profile-threshold" className="text-xs font-normal text-muted-foreground">
                      匹配阈值
                    </Label>
                    <Select
                      value={String(Math.round(aiMatchThreshold * 100) / 100)}
                      onValueChange={(v) => setAiMatchThreshold(Number(v))}
                    >
                      <SelectTrigger id="news-task-profile-threshold" size="sm" className="w-auto">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {buildThresholdOptions(aiMatchThreshold).map((opt) => (
                          <SelectItem key={opt.value} value={String(opt.value)}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setShowProfileCard(false)}
                  >
                    <ChevronUp />
                    <span>收起</span>
                  </Button>
                </>
              }
            />
            <Textarea
              id="news-task-profile"
              rows={2}
              value={companyProfile}
              onChange={(e) => setCompanyProfile(e.target.value)}
              placeholder="填写主营业务、核心资质、优势区域及预算偏好"
              className="min-h-16"
            />
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
            <div className="flex min-w-0 flex-wrap flex-1 items-center gap-2">
              <Sparkles className="size-3.5 shrink-0 text-primary" />
              <span className="text-sm font-semibold whitespace-nowrap text-foreground">
                企业画像：
              </span>
              <span
                className={cn('min-w-0 truncate text-xs', companyProfile.trim() ? 'text-body' : 'text-muted-foreground')}
                title={companyProfile.trim() || undefined}
              >
                {profilePreview}
              </span>
            </div>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => setShowProfileCard(true)}
              className="shrink-0"
            >
              <Edit3 />
              <span>编辑画像与阈值</span>
            </Button>
          </div>
        )}
        </CardContent>
      </Card>

      {/* 任务执行 / AI 过滤结果预览区（置于任务列表上方，执行完立即可见无需翻页到底部） */}
      {taskPreviewTitle && (
        <Card className="border-[1.5px] border-primary-border">
          <CardContent className="flex flex-col gap-4">
          <SectionHeader
            as="h4"
            className="border-b pb-3"
            title={taskPreviewTitle}
            actions={
              <>
              {taskPreviewTaskId && (
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => handleJumpTaskToNotices(taskPreviewTaskId)}
                >
                  <span>在标讯库中查看</span>
                  <ArrowRight />
                </Button>
              )}
              <Tooltip content="关闭预览" wrapperClassName="shrink-0">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  onClick={() => {
                    setTaskPreviewTitle('');
                    setTaskPreviewTaskId('');
                    setTaskPreviewItems([]);
                    patchNewsSnapshot({
                      taskPreviewTitle: '',
                      taskPreviewTaskId: '',
                      taskPreviewItems: [],
                    });
                  }}
                  aria-label="关闭预览"
                >
                  <X />
                </Button>
              </Tooltip>
              </>
            }
          />

          {taskPreviewItems.length === 0 ? (
            <Empty className="px-4 py-8">
              <EmptyDescription>暂无匹配记录</EmptyDescription>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2">
              {taskPreviewItems.map((item, idx) => {
                const reason =
                  typeof item.extra_meta?.relevance_reason === 'string'
                    ? item.extra_meta.relevance_reason
                    : '';
                return (
                  <Card
                    key={item.id || idx}
                    className="flex-row flex-wrap items-start justify-between gap-3.5 px-4 py-3.5 shadow-none md:py-3.5"
                  >
                    <div className="min-w-0 flex-[1_1_100%] md:flex-[1_1_340px]">
                      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                        {renderNoticeTypeBadge(item.notice_type)}
                        {item.area && (
                          <Badge variant="neutral">{item.area}</Badge>
                        )}
                        {item.budget && (
                          <Badge
                            variant="warning"
                            className="font-semibold tabular-nums"
                          >
                            {item.budget}
                          </Badge>
                        )}
                        {item.relevance_score > 0 && (
                          <Badge variant="success" className="tabular-nums">
                            AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                          </Badge>
                        )}
                      </div>
                      <Button
                        variant="link"
                        type="button"
                        onClick={() => void openNoticeDrawer(item)}
                        className={NOTICE_TITLE_BUTTON_CLASS}
                      >
                        {item.title}
                      </Button>
                      <div className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
                        {item.pub_date && <span>{item.pub_date}</span>}
                        {item.source && <span>来源：{item.source}</span>}
                        {item.purchaser && <span>采购人：{item.purchaser}</span>}
                      </div>
                      {reason && (
                        <div
                          className="mt-1.5 rounded-sm border bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body"
                        >
                          AI 推荐理由：{reason}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap gap-1.5">
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={() => void openNoticeDrawer(item)}
                      >
                        详情
                      </Button>
                      {item.id && canCreateProject && (
                        <Button
                          variant="soft"
                          size="sm"
                          type="button"
                          onClick={() => void handleConvertToProject(item, true)}
                          disabled={Boolean(convertingId)}
                        >
                          {convertingId === item.id ? '立项中...' : '一键立项'}
                        </Button>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
          </CardContent>
        </Card>
      )}

      {/* 监控任务列表与新建面板 */}
      <Card>
        <CardContent>
        <SectionHeader
          className="mb-4"
          icon={<Bell />}
          title="监控任务"
          titleExtra={
            /* 只在自动监控未运行时提示；正常运行属于默认状态，不再挂徽标 */
            schedulerStatus && !schedulerStatus.running ? (
              <Tooltip
                disabled={!schedulerStatus.last_tick_at}
                content={
                  schedulerStatus.last_tick_at
                    ? `最近一次自动监控：${new Date(schedulerStatus.last_tick_at).toLocaleString()}`
                    : ''
                }
              >
                <Badge variant="warning">自动监控未运行</Badge>
              </Tooltip>
            ) : undefined
          }
          actions={
            <>
            <Tooltip content="刷新任务列表与自动监控状态">
              <Button
                variant="secondary"
                size="icon-sm"
                type="button"
                onClick={() => {
                  void loadTasks();
                  void loadSchedulerStatus();
                }}
                aria-label="刷新任务列表与自动监控状态"
              >
                <RefreshCw />
              </Button>
            </Tooltip>
            <Button
              variant={showAddTask ? 'secondary' : 'primary'}
              size="sm"
              type="button"
              onClick={() => setShowAddTask((prev) => !prev)}
              aria-expanded={showAddTask}
            >
              <Plus />
              <span>{showAddTask ? '收起表单' : '新建监控任务'}</span>
            </Button>
            </>
          }
        />


        {showAddTask && (
          <div
            className="mb-5 rounded-lg border border-primary-border bg-muted/50 p-3.5 md:p-5"
          >
            {/* 基础必填项与频次 */}
            <div
              className="mb-3 grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,210px),1fr))]"
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-new-task-name" className="text-xs">
                  任务名称 *
                </Label>
                <Input
                  id="news-new-task-name"
                  type="text"
                  value={newTaskName}
                  onChange={(e) => setNewTaskName(e.target.value)}
                  placeholder="如：电网与算力中心项目监控"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-new-task-keywords" className="text-xs">
                  包含以下任一关键词（逗号分隔）*
                </Label>
                <Input
                  id="news-new-task-keywords"
                  type="text"
                  value={newTaskKeywords}
                  onChange={(e) => setNewTaskKeywords(e.target.value)}
                  placeholder="智慧城市, 算力, 变电站"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-new-task-lookback" className="text-xs">
                  发布时间范围
                </Label>
                <Select value={String(newTaskLookback)} onValueChange={(v) => setNewTaskLookback(Number(v))}>
                  <SelectTrigger id="news-new-task-lookback">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {spanOptions.map((sp) => (
                      <SelectItem key={sp.code} value={String(sp.hours)}>
                        {sp.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-new-task-interval" className="text-xs">
                  监控频率
                </Label>
                <Select value={String(newTaskInterval)} onValueChange={(v) => setNewTaskInterval(Number(v))}>
                  <SelectTrigger id="news-new-task-interval">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {buildIntervalOptions(newTaskInterval).map((opt) => (
                      <SelectItem key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* 点选地区范围 */}
            <div className="mb-3 flex flex-col gap-1.5">
              <div id="news-new-task-regions-label" className="text-xs font-medium text-body">
                关注地区范围（可多选，不选则覆盖全网核心检索源）
              </div>
              <div role="group" aria-labelledby="news-new-task-regions-label" className="flex flex-wrap gap-1.5">
                {regionList.map((reg) => {
                  const selected = newTaskRegions.includes(reg.region);
                  return (
                    <Button
                      variant={selected ? 'soft' : 'secondary'}
                      size="sm"
                      type="button"
                      key={reg.region}
                      aria-pressed={selected}
                      onClick={() => toggleNewTaskRegion(reg.region)}
                    >
                      {selected ? <Check /> : <Plus />}
                      <span>
                        {reg.region} ({reg.source_count})
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>

            {/* 高级筛选、指定站点与推送设置（默认折叠） */}
            <Collapsible className="mb-4 rounded-md border bg-card px-3 py-1.5">
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-mx-1.5 h-auto max-w-full flex-wrap justify-start min-h-7.5 px-1.5 py-1 text-left text-xs font-semibold whitespace-normal [&[data-state=open]>svg]:rotate-90"
                >
                  <ChevronRight className="transition-transform" />
                  <span>高级筛选、指定站点与推送设置（可选）</span>
                  {taskAdvancedCount > 0 && (
                    <Badge variant="primary" size="sm">
                      已配置 {taskAdvancedCount} 项
                    </Badge>
                  )}
                </Button>
              </CollapsibleTrigger>

              <CollapsibleContent className="mt-2 mb-1.5 flex flex-col gap-3">
                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,190px),1fr))]"
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-new-task-must" className="text-xs">
                      必须同时包含（可选）
                    </Label>
                    <Input
                      id="news-new-task-must"
                      type="text"
                      value={newTaskMustContain}
                      onChange={(e) => setNewTaskMustContain(e.target.value)}
                      placeholder="如：招标, 系统"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-new-task-exclude" className="text-xs">
                      排除以下关键词（可选）
                    </Label>
                    <Input
                      id="news-new-task-exclude"
                      type="text"
                      value={newTaskExclude}
                      onChange={(e) => setNewTaskExclude(e.target.value)}
                      placeholder="如：流标, 废标, 已结束"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-new-task-depth" className="text-xs">
                      查找深度
                    </Label>
                    <Select value={String(newTaskMaxPages)} onValueChange={(v) => setNewTaskMaxPages(Number(v))}>
                      <SelectTrigger id="news-new-task-depth">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DEPTH_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={String(opt.value)}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* 勾选内置招采站点 */}
                <div>
                  <div
                    className="mb-1.5 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div id="news-new-task-sources-label" className="text-xs font-medium text-body">
                      指定内置招采站点（已选 {newTaskSources.length} / {catalog?.sources.length || 0}）
                    </div>
                    <Select value={newTaskSiteRegionFilter} onValueChange={setNewTaskSiteRegionFilter}>
                      <SelectTrigger aria-label="按地区筛选可选站点" size="sm" className="w-full md:w-auto">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">全部地区站点</SelectItem>
                        {regionList.map((reg) => (
                          <SelectItem key={reg.region} value={reg.region}>
                            {reg.region}（{reg.source_count} 站）
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div
                    role="group"
                    aria-labelledby="news-new-task-sources-label"
                    className="grid max-h-55 grid-cols-1 gap-0.5 overflow-y-auto rounded-md border bg-muted/50 p-1.5 md:grid-cols-[repeat(auto-fill,minmax(min(100%,225px),1fr))] md:gap-1.5 md:p-2.5"
                  >
                    {(catalog?.sources || [])
                      .filter(
                        (src) =>
                          newTaskSiteRegionFilter === 'all' ||
                          (src.region || '全国') === newTaskSiteRegionFilter,
                      )
                      .map((src) => {
                        const checked = newTaskSources.includes(src.id);
                        return (
                          <Label
                            className="min-w-0 cursor-pointer gap-1.5 rounded-sm px-1.5 text-xs font-normal hover:bg-muted max-md:min-h-9 pointer-coarse:min-h-9 md:p-1"
                            key={src.id}
                          >
                            <Checkbox
                              checked={checked}
                              onCheckedChange={() => toggleNewTaskSource(src.id)}
                            />
                            <span
                              className="truncate"
                              title={`[${src.region || '全国'}] ${src.name} (${src.industry})`}
                            >
                              [{src.region || '全国'}] {src.name}
                            </span>
                          </Label>
                        );
                      })}
                  </div>
                </div>

                {/* 附加自定义网址与群机器人 Webhook */}
                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))]"
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-new-task-custom-sites" className="text-xs">
                      自定义监控网址（可选）
                    </Label>
                    <Input
                      id="news-new-task-custom-sites"
                      type="text"
                      value={newTaskCustomSites}
                      onChange={(e) => setNewTaskCustomSites(e.target.value)}
                      placeholder="https://example.gov.cn/zbgg, https://..."
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-new-task-webhook" className="text-xs">
                      群机器人推送地址（飞书 / 企微 / 钉钉，可选）
                    </Label>
                    <Input
                      id="news-new-task-webhook"
                      type="url"
                      value={newTaskWebhook}
                      onChange={(e) => setNewTaskWebhook(e.target.value)}
                      placeholder="选填：https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    />
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>

            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                type="button"
                onClick={() => setShowAddTask(false)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                type="button"
                onClick={() => void handleAddTask()}
                disabled={creatingTask}
              >
                {creatingTask && <Spinner className="size-3.5" aria-hidden="true" />}
                <span>{creatingTask ? '创建中...' : '确认创建'}</span>
              </Button>
            </div>
          </div>
        )}

        {tasks.length === 0 && !tasksLoaded ? (
          <Empty size="lg" className="gap-2.5">
            <Spinner className="size-6 text-primary" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">正在加载监控任务...</p>
          </Empty>
        ) : tasks.length === 0 && tasksError ? (
          <Empty size="lg">
            <EmptyHeader>
              <EmptyMedia>
                <AlertTriangle className="size-7 text-destructive" />
              </EmptyMedia>
              <EmptyDescription className="text-destructive">{tasksError}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="secondary" type="button" onClick={() => void loadTasks()}>
                <RefreshCw />
                <span>重试</span>
              </Button>
            </EmptyContent>
          </Empty>
        ) : tasks.length === 0 ? (
          showAddTask ? null : (
          <Empty size="lg">
            <EmptyHeader className="max-w-120">
              <EmptyMedia>
                <Bell className="size-8.5 text-muted-foreground/50" />
              </EmptyMedia>
              <EmptyTitle>暂无监控任务</EmptyTitle>
              <EmptyDescription>
                设置关注的地区与核心关键词后，系统会按监控频率自动更新标讯并入库。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                variant="secondary"
                type="button"
                onClick={() => setActiveTab('crawler')}
              >
                <Globe />
                <span>先去源头直采试搜</span>
              </Button>
            </EmptyContent>
          </Empty>
          )
        ) : (() => {
          const renderTaskActions = (
            task: MonitorTaskItem,
            rowProgress: MonitorTaskProgressState | null,
            isRunningCrawl: boolean,
            isRunningFilter: boolean,
            isRowBusy: boolean,
            rowPct: number,
          ) => {
            const isToggling = togglingTaskId === task.id;
            const isViewing = viewingTaskId === task.id;
            const isDeleting = deletingTaskId === task.id;
            return (
              // 两组按钮各自不拆行：放不下时第二组（编辑 / 暂停 / 删除）整体换到下一行
              <div
                className="inline-flex flex-wrap items-center justify-start gap-1.5 lg:justify-end"
              >
                <div className="flex flex-nowrap items-center gap-1.5">
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => void handleRunTask(task)}
                  disabled={isRowBusy || isDeleting}
                >
                  {isRunningCrawl ? (
                    <Spinner className="size-3" aria-hidden="true" />
                  ) : (
                    <Play />
                  )}
                  <span>
                    {isRunningCrawl
                      ? `更新中 ${rowPct}%`
                      : runningTaskId === task.id && !rowProgress
                        ? taskActionLabel || '运行中'
                        : '立即更新'}
                  </span>
                </Button>

                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void handleSemanticFilter(task)}
                  disabled={isRowBusy || isDeleting}
                >
                  {isRunningFilter ? (
                    <Spinner className="size-3" aria-hidden="true" />
                  ) : (
                    <Sparkles />
                  )}
                  <span>{isRunningFilter ? `AI 挑标 ${rowPct}%` : 'AI 挑标'}</span>
                </Button>

                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void handleViewTaskResults(task)}
                  disabled={isViewing || isDeleting}
                >
                  {isViewing && <Spinner className="size-3" aria-hidden="true" />}
                  <span>{isViewing ? '加载中' : '结果'}</span>
                </Button>
                </div>

                <div className="flex flex-nowrap items-center gap-1.5">
                <Tooltip content="编辑监控任务配置（对团队生效）">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => openEditTaskModal(task)}
                    disabled={isRowBusy || isDeleting}
                  >
                    <Edit3 />
                    <span>编辑</span>
                  </Button>
                </Tooltip>

                <Tooltip
                  content={
                    task.enabled
                      ? '暂停后该任务停止自动监控（对团队生效）'
                      : '启用后按监控频率自动更新（对团队生效）'
                  }
                >
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => void handleToggleTask(task)}
                    disabled={isToggling || isDeleting}
                  >
                    {isToggling && <Spinner className="size-3" aria-hidden="true" />}
                    <span>{isToggling ? '切换中' : task.enabled ? '暂停' : '启用'}</span>
                  </Button>
                </Tooltip>

                {canManageNews && (
                  <Tooltip content="删除监控任务（需二次确认）">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      onClick={() => {
                        setConfirmDeleteTask(task);
                        setDeleteTaskError('');
                      }}
                      disabled={isRowBusy || isDeleting}
                      aria-label={`删除监控任务「${task.name}」`}
                      className="text-destructive hover:not-disabled:text-destructive"
                    >
                      {isDeleting ? (
                        <Spinner className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Trash2 />
                      )}
                    </Button>
                  </Tooltip>
                )}
                </div>
              </div>
            );
          };

          const renderTaskProgressBox = (
            task: MonitorTaskItem,
            rowProgress: MonitorTaskProgressState,
            rowPct: number,
          ) => {
            const isCancelling = Boolean(cancellingTaskMap[`monitor:${task.id}`]);
            return (
              <div className="border-l-3 border-l-primary bg-primary-soft px-3.5 py-2.5 max-lg:rounded-md">
                <div
                  className="mb-2 flex flex-wrap items-center justify-between gap-3"
                >
                  <div
                    className="inline-flex min-w-0 flex-[1_1_240px] items-center gap-2 text-xs font-semibold text-primary-strong"
                  >
                    <Badge
                      variant="primary"
                      size="sm"
                      className="shrink-0"
                    >
                      {rowProgress.taskType === 'news_semantic_filter'
                        ? 'AI 挑标'
                        : '立即更新'}
                    </Badge>
                    <Spinner
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="break-words">{rowProgress.message}</span>
                  </div>
                  <div
                    className="inline-flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground"
                  >
                    <span className="font-semibold tabular-nums">
                      {rowPct}%
                      {rowProgress.elapsedSeconds > 0
                        ? ` · 已耗时 ${rowProgress.elapsedSeconds}s`
                        : ''}
                    </span>
                    <Button
                      variant="soft"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelMonitorTask(task.id)}
                      disabled={isCancelling}
                    >
                      {isCancelling ? '取消中...' : '取消'}
                    </Button>
                  </div>
                </div>
                <Progress aria-label={`「${task.name}」执行进度`} size="sm" value={rowPct} />
              </div>
            );
          };

          if (isCompact) {
            return (
              <div className="flex flex-col gap-2.5">
                {tasks.map((task) => {
                  const rowProgress = monitorTaskProgressMap[task.id] || null;
                  const isRunningCrawl = rowProgress?.taskType === 'news_task_run';
                  const isRunningFilter = rowProgress?.taskType === 'news_semantic_filter';
                  const isRowBusy = Boolean(rowProgress) || runningTaskId === task.id;
                  const rowPct = rowProgress
                    ? Math.max(5, Math.min(99, Math.round(rowProgress.progress * 100)))
                    : 0;
                  const taskRegions = task.regions || [];
                  const taskSiteNames = (task.sites || []).map((sid) => sourceMap.get(sid)?.name || sid);
                  return (
                    <Card
                      key={task.id}
                      size="sm"
                      // 已暂停的任务用灰底区分（不整体调低透明度，文字对比度不受影响）
                      className={cn('gap-2.5 px-4 shadow-none data-[size=sm]:gap-2.5', !(task.enabled || isRowBusy) && 'bg-muted/50')}
                    >
                      <div className="flex flex-wrap justify-between items-start gap-2">
                        <div className="text-base font-semibold text-foreground">
                          {task.name}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={task.enabled ? 'success' : 'neutral'}>
                            {task.enabled ? '自动监控中' : '已暂停'}
                          </Badge>
                          {task.webhook_url && (
                            <Tooltip content={task.webhook_url}>
                              <Badge variant="primary">
                                <Send /> 已配群推送
                              </Badge>
                            </Tooltip>
                          )}
                        </div>
                      </div>

                      <div className="text-xs leading-relaxed text-body">
                        <div>包含任一：{task.keywords || '（全部）'}</div>
                        {task.must_contain_keywords && (
                          <div className="text-success-strong">
                            必须同时含：{task.must_contain_keywords}
                          </div>
                        )}
                        {task.exclude_keywords && (
                          <div className="text-destructive">
                            排除：{task.exclude_keywords}
                          </div>
                        )}
                      </div>

                      <div className="text-xs leading-relaxed text-muted-foreground tabular-nums">
                        <div>
                          {formatLookbackShort(task.lookback_hours)} · {getDepthShortLabel(task.max_pages)} · {formatIntervalShort(task.interval_minutes)}
                        </div>
                        {taskRegions.length > 0 && <div>地区范围：{taskRegions.join('、')}</div>}
                        {taskSiteNames.length > 0 && (
                          <div>
                            指定源：{taskSiteNames.slice(0, 3).join('、')}
                            {taskSiteNames.length > 3 ? ` 等 ${taskSiteNames.length} 个` : ''}
                          </div>
                        )}
                        {taskRegions.length === 0 && taskSiteNames.length === 0 && (
                          <div>查找范围：全网核心检索源</div>
                        )}
                        <div className="mt-0.5 flex flex-wrap gap-3 text-muted-foreground">
                          {task.creator_name && (
                            <span className="inline-flex items-center gap-1">
                              <User className="size-3" /> 创建人：{task.creator_name}
                            </span>
                          )}
                          {task.last_run_at && (
                            <span>上次运行：{new Date(task.last_run_at).toLocaleString()}</span>
                          )}
                        </div>
                      </div>

                      <div className="border-t border-t-muted pt-2">
                        {renderTaskActions(task, rowProgress, isRunningCrawl, isRunningFilter, isRowBusy, rowPct)}
                      </div>

                      {rowProgress && renderTaskProgressBox(task, rowProgress, rowPct)}
                    </Card>
                  );
                })}
              </div>
            );
          }

          return (
            <Table containerClassName="overflow-x-auto">
              <TableHeader>
                <TableRow>
                  <TableHead className="min-w-42.5">任务名称与状态</TableHead>
                  <TableHead className="min-w-50">筛选条件</TableHead>
                  <TableHead className="min-w-50">查找范围与频率</TableHead>
                  <TableHead className="min-w-85 text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tasks.map((task) => {
                  const rowProgress = monitorTaskProgressMap[task.id] || null;
                  const isRunningCrawl = rowProgress?.taskType === 'news_task_run';
                  const isRunningFilter = rowProgress?.taskType === 'news_semantic_filter';
                  const isRowBusy = Boolean(rowProgress) || runningTaskId === task.id;
                  const rowPct = rowProgress
                    ? Math.max(5, Math.min(99, Math.round(rowProgress.progress * 100)))
                    : 0;
                  const taskRegions = task.regions || [];
                  const taskSiteNames = (task.sites || []).map((sid) => sourceMap.get(sid)?.name || sid);
                  return (
                    <Fragment key={task.id}>
                      {/* 已暂停的任务用灰底区分（不整体调低透明度，文字对比度不受影响） */}
                      <TableRow className={cn(!(task.enabled || isRowBusy) && '[&>td]:bg-muted/50')}>
                        <TableCell>
                          <div className="mb-1 text-sm font-semibold text-foreground">
                            {task.name}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={task.enabled ? 'success' : 'neutral'}>
                              {task.enabled ? '自动监控中' : '已暂停'}
                            </Badge>
                            {task.webhook_url && (
                              <Tooltip content={task.webhook_url}>
                                <Badge variant="primary">
                                  <Send /> 已配群推送
                                </Badge>
                              </Tooltip>
                            )}
                          </div>
                          {task.creator_name && (
                            <div
                                className="mt-1.5 inline-flex items-center gap-1 text-2xs text-muted-foreground"
                            >
                              <User className="size-3" />
                              <span>创建人：{task.creator_name}</span>
                            </div>
                          )}
                        </TableCell>

                        <TableCell>
                          <div className="text-xs leading-normal text-body">
                            <div>包含任一：{task.keywords || '（全部）'}</div>
                            {task.must_contain_keywords && (
                              <div className="text-success-strong">
                                必须同时含：{task.must_contain_keywords}
                              </div>
                            )}
                            {task.exclude_keywords && (
                              <div className="text-destructive">
                                排除：{task.exclude_keywords}
                              </div>
                            )}
                          </div>
                        </TableCell>

                        <TableCell>
                          <div className="text-xs leading-normal text-muted-foreground tabular-nums">
                            <div>
                              {formatLookbackShort(task.lookback_hours)} · {getDepthShortLabel(task.max_pages)} · {formatIntervalShort(task.interval_minutes)}
                            </div>
                            {taskRegions.length > 0 && (
                              <div>地区范围：{taskRegions.join('、')}</div>
                            )}
                            {taskSiteNames.length > 0 && (
                              <div>
                                指定源：{taskSiteNames.slice(0, 3).join('、')}
                                {taskSiteNames.length > 3 ? ` 等 ${taskSiteNames.length} 个` : ''}
                              </div>
                            )}
                            {taskRegions.length === 0 && taskSiteNames.length === 0 && (
                              <div>查找范围：全网核心检索源</div>
                            )}
                            {task.last_run_at && (
                              <div className="text-muted-foreground">
                                上次运行：{new Date(task.last_run_at).toLocaleString()}
                              </div>
                            )}
                          </div>
                        </TableCell>

                        <TableCell className="text-right">
                          {renderTaskActions(task, rowProgress, isRunningCrawl, isRunningFilter, isRowBusy, rowPct)}
                        </TableCell>
                      </TableRow>
                      {rowProgress && (
                        <TableRow>
                          <TableCell className="p-0" colSpan={4}>
                            {renderTaskProgressBox(task, rowProgress, rowPct)}
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          );
        })()}
        </CardContent>
      </Card>
    </div>
    );
  };

  // ========== 右侧滑出式「标讯结构化提取详情」抽屉 ==========
  const renderDetailDrawer = () => {
    if (!drawerNotice) return null;

    const extraMeta = drawerNotice.extra_meta || {};
    const annexNames = Array.isArray(extraMeta.annex_names)
      ? (extraMeta.annex_names as unknown[]).map((x) => String(x)).filter(Boolean)
      : [];
    const budgetRaw = typeof extraMeta.budget_raw === 'string' ? extraMeta.budget_raw : '';
    const budgetWan = typeof extraMeta.budget_wan === 'number' ? extraMeta.budget_wan : null;
    const drawerAiReason = getRelevanceReason(drawerNotice);
    const isConverting = Boolean(drawerNotice.id && convertingId === drawerNotice.id);

    return (
      <Sheet
        open={drawerOpen}
        onOpenChange={(next) => {
          if (!next) closeDetailDrawer();
        }}
      >
        <SheetContent side="right" size="lg" dismissible={!savingNoticeEdit}>
          {/* 抽屉固定头部 */}
          <SheetHeader>
              <div className="flex flex-wrap items-center gap-1.5">
                {renderNoticeTypeBadge(drawerNotice.notice_type)}
                {drawerNotice.area && (
                  <Badge
                    variant={drawerNotice.area !== '全国' ? 'primary' : 'neutral'}
                    className="font-semibold"
                  >
                    <MapPin /> {drawerNotice.area}
                  </Badge>
                )}
                {drawerNotice.industry && (
                  <Badge variant="neutral">{drawerNotice.industry}</Badge>
                )}
                {drawerNotice.relevance_score > 0 && (
                  <Badge
                    variant={drawerNotice.relevance_score >= 0.6 ? 'success' : 'primary'}
                    className="font-semibold tabular-nums"
                  >
                    <Sparkles /> AI 匹配 {(drawerNotice.relevance_score * 100).toFixed(0)}%
                  </Badge>
                )}
              </div>

            <SheetTitle className="mt-1.5 text-lg leading-normal font-bold break-words md:text-xl">
              {drawerNotice.title}
            </SheetTitle>
          </SheetHeader>

          {/* 抽屉内联报错条（固定在头部下方，不随正文滚动） */}
          {drawerError && (
            <div className="shrink-0 px-3.5 pt-2.5 md:px-5.5 md:pt-3">
              <Alert variant="danger">
                <AlertTriangle />
                <AlertDescription>{drawerError}</AlertDescription>
                <AlertClose onClick={() => setDrawerError('')} aria-label="关闭抽屉错误提示" />
              </Alert>
            </div>
          )}

          {/* 抽屉滚动内容区 */}
          <SheetBody className="flex flex-col gap-4 md:gap-5">
            {drawerLoading && (
              <Alert variant="info">
                <Spinner aria-hidden="true" />
                <AlertDescription>正在加载完整公告正文与核心信息...</AlertDescription>
              </Alert>
            )}

            {/* 匹配分已在抽屉头部徽标显示，这里只补充推荐理由 */}
            {drawerAiReason && (
              <Alert variant="success">
                <Sparkles />
                <AlertDescription>
                  <strong>AI 推荐理由：</strong>
                  {drawerAiReason}
                </AlertDescription>
              </Alert>
            )}

            {/* 内联字段修正模式 */}
            {isEditingNotice && (
              <Card size="sm" className="gap-0 border-primary-border bg-muted/50 px-4 data-[size=sm]:gap-0">
                <div className="mb-3 text-sm font-semibold text-foreground">
                  手动补充/修正信息
                </div>
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-[1fr_1fr]">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-type" className="text-xs">
                      公告类型
                    </Label>
                    <Select
                      value={editForm.notice_type || ''}
                      onValueChange={(v) => setEditForm((f) => ({ ...f, notice_type: v }))}
                    >
                      <SelectTrigger id="news-edit-notice-type" size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(catalog?.notice_types || ['招标公告', '采购公告', '中标公告', '更正公告', '流标公告']).map((t) => (
                          <SelectItem key={t} value={t}>
                            {t}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-area" className="text-xs">
                      省份地区
                    </Label>
                    <Select
                      value={editForm.area || ''}
                      onValueChange={(v) => setEditForm((f) => ({ ...f, area: v }))}
                    >
                      <SelectTrigger id="news-edit-notice-area" size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(catalog?.provinces || ['全国']).map((p) => (
                          <SelectItem key={p} value={p}>
                            {p}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-budget" className="text-xs">
                      预算 / 控制价
                    </Label>
                    <Input
                      id="news-edit-notice-budget"
                      size="sm"
                      type="text"
                      value={editForm.budget || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, budget: e.target.value }))}
                      placeholder="如：580万元"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-tender-end" className="text-xs">
                      投标 / 响应截止时间
                    </Label>
                    <Input
                      id="news-edit-notice-tender-end"
                      size="sm"
                      type="text"
                      value={editForm.tender_end_time || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, tender_end_time: e.target.value }))}
                      placeholder="如：2026-12-10 09:30"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-purchaser" className="text-xs">
                      采购人
                    </Label>
                    <Input
                      id="news-edit-notice-purchaser"
                      size="sm"
                      type="text"
                      value={editForm.purchaser || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, purchaser: e.target.value }))}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-agency" className="text-xs">
                      代理机构
                    </Label>
                    <Input
                      id="news-edit-notice-agency"
                      size="sm"
                      type="text"
                      value={editForm.agency || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, agency: e.target.value }))}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-project-code" className="text-xs">
                      项目编号
                    </Label>
                    <Input
                      id="news-edit-notice-project-code"
                      size="sm"
                      type="text"
                      value={editForm.project_code || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, project_code: e.target.value }))}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="news-edit-notice-purchase-method" className="text-xs">
                      采购方式
                    </Label>
                    <Input
                      id="news-edit-notice-purchase-method"
                      size="sm"
                      type="text"
                      value={editForm.purchase_method || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, purchase_method: e.target.value }))}
                      placeholder="公开招标 / 竞争性磋商"
                    />
                  </div>
                </div>
                <div className="mt-3 flex justify-end gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={savingNoticeEdit}
                    onClick={() => setIsEditingNotice(false)}
                  >
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void handleSaveNoticeEdit()}
                    disabled={savingNoticeEdit}
                  >
                    {savingNoticeEdit ? (
                      <Spinner className="size-3" aria-hidden="true" />
                    ) : (
                      <Check />
                    )}
                    <span>保存修正</span>
                  </Button>
                </div>
              </Card>
            )}

            {/* 分区 1：基础溯源信息 */}
            <section>
              <div className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground mb-2.5">
                <Globe className="size-4 text-primary" />
                <span>基础溯源信息</span>
              </div>
              <div
                className="grid grid-cols-1 gap-x-5 gap-y-2.5 rounded-lg border bg-muted/50 px-3.5 py-3 text-sm md:grid-cols-2 md:px-4 md:py-3.5"
              >
                <div>
                  <span className="text-muted-foreground">来源平台：</span>
                  <strong className="text-foreground">{drawerNotice.source || '—'}</strong>
                </div>
                <div>
                  <span className="text-muted-foreground">发布日期：</span>
                  <span className="text-foreground tabular-nums">
                    {drawerNotice.pub_date || '—'}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">项目编号：</span>
                  <span className="font-mono text-xs text-foreground">
                    {drawerNotice.project_code || '—'}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground">原文链接：</span>
                  {isPublicExternalUrl(drawerNotice.url) ? (
                    <Button
                      variant="link"
                      type="button"
                      onClick={() => openExternalUrl(drawerNotice.url)}
                      // 行内链接保持文字行高，手机与触屏上用透明外扩把点击区域补到约 36px，行距与上面几行一致
                      className="relative gap-1 align-baseline after:absolute after:-inset-y-2 after:inset-x-0 md:pointer-fine:after:hidden"
                    >
                      <span>查看官网原文</span>
                      <ExternalLink className="size-3" />
                    </Button>
                  ) : (
                    <span className="text-muted-foreground">网页粘贴导入（无官网原文链接）</span>
                  )}
                </div>
              </div>
            </section>

            {/* 分区 2：商务核心要素（6 级漏斗提取） */}
            <section>
              <div className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground mb-2.5">
                <Briefcase className="size-4 text-warning" />
                <span>商务核心要素</span>
              </div>
              <Card size="sm" className="gap-3.5 px-4 shadow-none data-[size=sm]:gap-3.5">
                {/* 预算/控制价指标条，右侧附折算徽标（预算本身已是「万元」时不再重复折算） */}
                <KpiCard
                  tone={drawerNotice.budget ? 'warning' : 'neutral'}
                  label={`预算 / 控制价${drawerNotice.budget_label ? `（${drawerNotice.budget_label}）` : ''}`}
                  value={drawerNotice.budget || '未披露'}
                  valueTone={drawerNotice.budget ? 'warning' : 'neutral'}
                  meta={budgetRaw && budgetRaw !== drawerNotice.budget ? `原文片段：${budgetRaw}` : undefined}
                  aside={
                    budgetWan !== null &&
                    !(drawerNotice.budget || '').includes('万') && (
                      <Badge variant="warning" className="tabular-nums">
                        折合 {budgetWan} 万元
                      </Badge>
                    )
                  }
                  className="shadow-none"
                />

                <div
                  className="grid grid-cols-1 gap-x-5 gap-y-3 text-sm md:grid-cols-2"
                >
                  <div>
                    <div className="mb-1 text-xs text-muted-foreground">采购人</div>
                    <div className="font-semibold text-foreground">{drawerNotice.purchaser || '—'}</div>
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-muted-foreground">代理机构</div>
                    <div className="font-medium text-body">{drawerNotice.agency || '—'}</div>
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-muted-foreground">采购方式</div>
                    <div className="font-medium text-body">{drawerNotice.purchase_method || '—'}</div>
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-muted-foreground">投标 / 响应截止时间</div>
                    <div
                      className={cn('font-semibold tabular-nums', drawerNotice.tender_end_time ? 'text-destructive' : 'text-foreground')}
                    >
                      {drawerNotice.tender_end_time || '—'}
                    </div>
                  </div>
                  {(drawerNotice.winning_bidder || drawerNotice.winning_amount) && (
                    <>
                      <div>
                        <div className="mb-1 text-xs text-muted-foreground">中标 / 成交人</div>
                        <div className="font-semibold text-success-strong">
                          {drawerNotice.winning_bidder || '—'}
                        </div>
                      </div>
                      <div>
                        <div className="mb-1 text-xs text-muted-foreground">中标 / 成交金额</div>
                        <div className="font-bold text-success-strong tabular-nums">
                          {drawerNotice.winning_amount || '—'}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </Card>
            </section>

            {/* 分区 3：防错配联系人列表 */}
            <section>
              <div className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground mb-2.5">
                <Phone className="size-4 text-success" />
                <span>联系人列表</span>
              </div>
              {drawerNotice.contacts && drawerNotice.contacts.length > 0 ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>角色</TableHead>
                      <TableHead>姓名</TableHead>
                      <TableHead>联系电话</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {drawerNotice.contacts.map((c, idx) => (
                      <TableRow key={idx}>
                        <TableCell className="text-muted-foreground">{c.role || '联系人'}</TableCell>
                        <TableCell className="font-semibold text-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            <User className="size-3.5 text-muted-foreground/70" /> {c.name || '—'}
                          </span>
                        </TableCell>
                        <TableCell className="font-mono font-semibold text-success-strong">
                          {c.phone || '—'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                <div
                  className="rounded-md border bg-muted/50 px-3.5 py-3 text-sm text-muted-foreground"
                >
                  暂未从正文中提取到明确配对的联系人信息
                </div>
              )}
            </section>

            {/* 分区 4：公开附件清单 */}
            <section>
              <div className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground mb-2.5">
                <Paperclip className="size-4 text-primary" />
                <span>公开附件清单</span>
              </div>
              {drawerNotice.file_urls.length > 0 || annexNames.length > 0 ? (
                <div
                  className="flex flex-col gap-2 rounded-md border bg-muted/50 px-3.5 py-3"
                >
                  {drawerNotice.file_urls.map((fileUrl, idx) => (
                    <Button
                      variant="secondary"
                      size="sm"
                      key={`url-${idx}`}
                      type="button"
                      onClick={() => openExternalUrl(fileUrl)}
                      className="w-full justify-between h-8.5 px-3 py-0 text-primary hover:not-disabled:text-primary"
                    >
                      <span
                        className="inline-flex min-w-0 items-center gap-1.5 truncate"
                      >
                        <Download className="shrink-0" />
                        <span className="overflow-hidden text-ellipsis">
                          {extractFilenameFromUrl(fileUrl)}
                        </span>
                      </span>
                      <ExternalLink className="shrink-0" />
                    </Button>
                  ))}
                  {annexNames.length > 0 && (
                    <div className={cn(drawerNotice.file_urls.length > 0 ? 'mt-1' : 'mt-0')}>
                      <div className="mb-1.5 text-xs text-muted-foreground">
                        正文提及附件文件名：
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {annexNames.map((name, idx) => (
                          <Badge variant="primary" key={`name-${idx}`} title={name}>
                            <span className="min-w-0 truncate">{name}</span>
                          </Badge>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="rounded-md border bg-muted/50 px-3.5 py-3 text-sm text-muted-foreground"
                >
                  未检测到公开下载附件链接
                </div>
              )}
            </section>

            {/* 分区 5：公告正文（14px / 1.72 舒适阅读行高） */}
            <section>
              <div className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground mb-2.5">
                <FileText className="size-4 text-muted-foreground" />
                <span>公告正文</span>
              </div>
              <Card className="gap-0 p-3.5 wrap-anywhere shadow-none md:p-5">
                {renderCleanedNoticeContent(drawerNotice.content || drawerNotice.brief_text || '')}
              </Card>
            </section>
          </SheetBody>

          {/* 抽屉底部操作栏（唯一主按钮原则，底栏自带安全区内边距） */}
          <SheetFooter className="bg-card md:gap-3">
            <div
              className="flex flex-wrap items-center gap-2.5 max-md:w-full max-md:justify-between md:gap-3"
            >
              {canCreateProject && (
                <Label className="cursor-pointer gap-1.5 text-xs font-normal text-muted-foreground">
                  <Checkbox
                    checked={downloadAnnexOnConvert}
                    onCheckedChange={(v) => setDownloadAnnexOnConvert(v === true)}
                  />
                  <span>立项时同步下载公开附件</span>
                </Label>
              )}

              {drawerNotice.id && (
                <Button
                  variant={isEditingNotice ? 'soft' : 'secondary'}
                  size="sm"
                  type="button"
                  disabled={savingNoticeEdit}
                  onClick={() => (isEditingNotice ? setIsEditingNotice(false) : handleStartEditNotice())}
                >
                  <Edit3 />
                  <span>{isEditingNotice ? '取消编辑' : '编辑整理字段'}</span>
                </Button>
              )}
            </div>

            <div
              className="flex flex-wrap items-center gap-2 max-md:w-full"
            >
              {isConverting && convertProgress && (
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => void handleCancelConvert()}
                  disabled={Boolean(cancellingTaskMap['convert'])}
                >
                  {cancellingTaskMap['convert'] ? '取消中...' : '取消立项'}
                </Button>
              )}
              {canCreateProject ? (
                <Tooltip
                  content={isConverting ? convertProgress?.message || '立项中' : '转为个人投标项目并进入招标解读'}
                  wrapperClassName="max-md:flex-1"
                >
                <Button
                  variant="primary"
                  type="button"
                  onClick={() => void handleConvertToProject(drawerNotice, downloadAnnexOnConvert)}
                  disabled={Boolean(convertingId) || !drawerNotice.id}
                  className="max-md:min-h-10 pointer-coarse:min-h-10 max-md:flex-1 max-md:justify-center"
                >
                  {isConverting ? (
                    <Spinner className="size-3.5" aria-hidden="true" />
                  ) : (
                    <FolderPlus />
                  )}
                  <span>
                    {/* 详细进度（含附件文件名）在页面顶部的立项进度横幅显示，按钮只显示百分比，避免长文案被截断 */}
                    {isConverting
                      ? `立项中 ${Math.max(5, Math.min(99, Math.round((convertProgress?.progress ?? 0.1) * 100)))}%`
                      : '一键立项'}
                  </span>
                </Button>
                </Tooltip>
              ) : (
                <Tooltip content="当前账号暂无创建标书项目权限，请联系管理员开启">
                  <Badge variant="neutral" className="h-8 px-3 py-0 text-xs">
                    当前账号无立项权限
                  </Badge>
                </Tooltip>
              )}
            </div>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  };

  // ========== 粘贴网页公告导入弹窗 ==========
  const renderManualModal = () => {
    const selectedSourceSpec = manualSourceId !== 'custom' ? sourceMap.get(manualSourceId) : undefined;
    const closeManualModal = () => {
      if (manualSubmitting) return;
      setManualModalOpen(false);
      setManualError('');
    };
    return (
      <Dialog
        open={manualModalOpen}
        onOpenChange={(next) => {
          if (!next) closeManualModal();
        }}
      >
        <DialogContent
          dismissible={!manualSubmitting}
          className="md:w-[min(660px,94vw)]"
        >
          {/* 弹窗固定头部 */}
          <DialogHeader>
            <DialogTitle className="inline-flex items-center gap-2">
              <ClipboardPaste className="size-5 text-primary" />
              <span>粘贴网页公告导入</span>
            </DialogTitle>
          </DialogHeader>

          {/* 弹窗内联报错条（固定在头部下方，校验或导入失败直接可见） */}
          {manualError && (
            <div className="shrink-0 px-4 pt-3 md:px-5 md:pt-3.5">
              <Alert variant="danger">
                <AlertTriangle />
                <AlertDescription>{manualError}</AlertDescription>
                <AlertClose onClick={() => setManualError('')} aria-label="关闭弹窗错误提示" />
              </Alert>
            </div>
          )}

          {/* 弹窗滚动表单区 */}
          <DialogBody className="flex flex-col gap-3.5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="news-manual-title" className="text-xs">
                公告标题（选填，留空取正文首行）
              </Label>
              <Input
                id="news-manual-title"
                type="text"
                value={manualTitle}
                onChange={(e) => {
                  setManualTitle(e.target.value);
                  if (manualError) setManualError('');
                }}
                placeholder="例如：XX 省电力公司 2026 年数字化变电站改造公开招标公告"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="news-manual-content" className="text-xs">
                公告正文
              </Label>
              <Textarea
                id="news-manual-content"
                rows={7}
                value={manualContent}
                onChange={(e) => {
                  setManualContent(e.target.value);
                  if (manualError) setManualError('');
                }}
                placeholder="粘贴公告全文，自动提取预算、截止时间、采购人与联系方式..."
                className="min-h-37.5"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr]">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="news-manual-source" className="text-xs">
                    来源平台
                  </Label>
                  {selectedSourceSpec && (
                    <Button
                      variant="link"
                      type="button"
                      onClick={() => openExternalUrl(selectedSourceSpec.home_url || selectedSourceSpec.origin)}
                      className="gap-1 text-xs max-md:min-h-9 pointer-coarse:min-h-9"
                    >
                      <span>打开该官网</span>
                      <ExternalLink className="size-3" />
                    </Button>
                  )}
                </div>
                <Select value={manualSourceId} onValueChange={setManualSourceId}>
                  <SelectTrigger id="news-manual-source">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="custom">网页粘贴导入（自定义来源）</SelectItem>
                    {(catalog?.sources || []).map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        [{s.region || '全国'}] {s.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-manual-pub-date" className="text-xs">
                  发布日期
                </Label>
                <Input
                  id="news-manual-pub-date"
                  type="date"
                  value={manualPubDate}
                  onChange={(e) => setManualPubDate(e.target.value)}
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="news-manual-url" className="text-xs">
                原文链接（选填）
              </Label>
              <Input
                id="news-manual-url"
                type="url"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="https://..."
              />
            </div>

            <div
              className={cn('grid grid-cols-1 gap-3', manualSourceId === 'custom' && 'md:grid-cols-2')}
            >
              {manualSourceId === 'custom' && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="news-manual-custom-source" className="text-xs">
                    自定义来源名称（选填）
                  </Label>
                  <Input
                    id="news-manual-custom-source"
                    type="text"
                    value={manualCustomSource}
                    onChange={(e) => setManualCustomSource(e.target.value)}
                    placeholder="如：某某市公共资源交易中心"
                  />
                </div>
              )}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-manual-project-code" className="text-xs">
                  项目编号（选填）
                </Label>
                <Input
                  id="news-manual-project-code"
                  type="text"
                  value={manualProjectCode}
                  onChange={(e) => setManualProjectCode(e.target.value)}
                  placeholder="如：CG-2026-0018"
                />
              </div>
            </div>
          </DialogBody>

          {/* 弹窗固定底栏 */}
          <DialogFooter>
            <Button
              variant="secondary"
              type="button"
              onClick={closeManualModal}
              disabled={manualSubmitting}
            >
              取消
            </Button>
            <Button
              variant="primary"
              type="button"
              onClick={() => void handleSubmitManualNotice()}
              disabled={manualSubmitting}
            >
              {manualSubmitting && (
                <Spinner className="size-3.5" aria-hidden="true" />
              )}
              <span>{manualSubmitting ? '提取入库中...' : '导入并自动提取要点'}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  };

  // ========== 编辑监控任务弹窗（支持全员协同维护共享任务） ==========
  const renderEditTaskModal = () => {
    const closeEditModal = () => {
      if (savingEditTask) return;
      setEditingTask(null);
      setEditTaskError('');
    };
    const editAdvancedCount =
      (editTaskMustContain.trim() ? 1 : 0) +
      (editTaskExclude.trim() ? 1 : 0) +
      (editTaskSources.length > 0 ? 1 : 0) +
      (editTaskCustomSites.trim() ? 1 : 0) +
      (editTaskWebhook.trim() ? 1 : 0);

    return (
      <Dialog
        open={Boolean(editingTask)}
        onOpenChange={(next) => {
          if (!next) closeEditModal();
        }}
      >
        <DialogContent
          dismissible={!savingEditTask}
          className="md:w-[min(700px,94vw)]"
          // 点遮罩不关闭；有未保存修改时 Esc 也不关闭，避免误触丢失多字段配置（右上角关闭与“取消”仍可关闭）
          onInteractOutside={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => {
            if (editTaskDirty) e.preventDefault();
          }}
        >
          {/* 弹窗头部 */}
          <DialogHeader>
            <DialogTitle className="inline-flex items-center gap-2">
              <Edit3 className="size-4 text-primary" />
              <span>编辑监控任务</span>
            </DialogTitle>
            <DialogDescription>
              该任务为团队共享任务，保存修改后将对团队全体成员生效
            </DialogDescription>
          </DialogHeader>

          {/* 内联报错条 */}
          {editTaskError && (
            <div className="shrink-0 px-4 pt-3 md:px-5 md:pt-3.5">
              <Alert variant="danger">
                <AlertTriangle />
                <AlertDescription>{editTaskError}</AlertDescription>
                <AlertClose onClick={() => setEditTaskError('')} aria-label="关闭编辑错误提示" />
              </Alert>
            </div>
          )}

          {/* 滚动表单区 */}
          <DialogBody className="flex flex-col gap-3.5">
            <div
              className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr]"
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-edit-task-name" className="text-xs">
                  任务名称 *
                </Label>
                <Input
                  id="news-edit-task-name"
                  type="text"
                  value={editTaskName}
                  onChange={(e) => {
                    setEditTaskName(e.target.value);
                    if (editTaskError) setEditTaskError('');
                  }}
                  placeholder="如：电网与算力中心项目监控"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-edit-task-keywords" className="text-xs">
                  包含以下任一关键词（逗号分隔）*
                </Label>
                <Input
                  id="news-edit-task-keywords"
                  type="text"
                  value={editTaskKeywords}
                  onChange={(e) => {
                    setEditTaskKeywords(e.target.value);
                    if (editTaskError) setEditTaskError('');
                  }}
                  placeholder="智慧城市, 算力, 变电站"
                />
              </div>
            </div>

            <div
              className="grid grid-cols-1 gap-3 md:grid-cols-3"
            >
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-edit-task-lookback" className="text-xs">
                  发布时间范围
                </Label>
                <Select value={String(editTaskLookback)} onValueChange={(v) => setEditTaskLookback(Number(v))}>
                  <SelectTrigger id="news-edit-task-lookback">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {spanOptions.map((sp) => (
                      <SelectItem key={sp.code} value={String(sp.hours)}>
                        {sp.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-edit-task-interval" className="text-xs">
                  监控频率
                </Label>
                <Select value={String(editTaskInterval)} onValueChange={(v) => setEditTaskInterval(Number(v))}>
                  <SelectTrigger id="news-edit-task-interval">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {buildIntervalOptions(editTaskInterval).map((opt) => (
                      <SelectItem key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="news-edit-task-depth" className="text-xs">
                  查找深度
                </Label>
                <Select value={String(editTaskMaxPages)} onValueChange={(v) => setEditTaskMaxPages(Number(v))}>
                  <SelectTrigger id="news-edit-task-depth">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {DEPTH_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* 关注地区范围 */}
            <div className="flex flex-col gap-1.5">
              <div id="news-edit-task-regions-label" className="text-xs font-medium text-body">
                关注地区范围（可多选，不选则覆盖全网核心检索源）
              </div>
              <div role="group" aria-labelledby="news-edit-task-regions-label" className="flex flex-wrap gap-1.5">
                {regionList.map((reg) => {
                  const selected = editTaskRegions.includes(reg.region);
                  return (
                    <Button
                      variant={selected ? 'soft' : 'secondary'}
                      size="sm"
                      type="button"
                      key={reg.region}
                      aria-pressed={selected}
                      onClick={() => toggleEditTaskRegion(reg.region)}
                    >
                      {selected ? <Check /> : <Plus />}
                      <span>
                        {reg.region} ({reg.source_count})
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>

            {/* 任务开关（匹配阈值属于本机偏好，只在 AI 挑标面板与企业画像卡中设置） */}
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/50 px-3 py-2.5"
            >
              <Label className="cursor-pointer gap-2 text-foreground">
                <Checkbox
                  checked={editTaskEnabled}
                  onCheckedChange={(v) => setEditTaskEnabled(v === true)}
                />
                <span>开启自动监控</span>
              </Label>
            </div>

            {/* 高级筛选、指定站点与推送设置（已有配置时默认展开） */}
            <Collapsible
              className="rounded-md border bg-muted/50 px-3 py-1.5"
              defaultOpen={editAdvancedCount > 0}
            >
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-mx-1.5 h-auto max-w-full flex-wrap justify-start min-h-7.5 px-1.5 py-1 text-left text-xs font-semibold whitespace-normal [&[data-state=open]>svg]:rotate-90"
                >
                  <ChevronRight className="transition-transform" />
                  <span>高级筛选、指定站点与推送设置（可选）</span>
                  {editAdvancedCount > 0 && (
                    <Badge variant="primary" size="sm">
                      已配置 {editAdvancedCount} 项
                    </Badge>
                  )}
                </Button>
              </CollapsibleTrigger>

              <CollapsibleContent className="mt-2 mb-1.5 flex flex-col gap-3">
                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr]"
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-edit-task-must" className="text-xs">
                      必须同时包含（可选）
                    </Label>
                    <Input
                      id="news-edit-task-must"
                      type="text"
                      value={editTaskMustContain}
                      onChange={(e) => setEditTaskMustContain(e.target.value)}
                      placeholder="如：招标, 系统"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-edit-task-exclude" className="text-xs">
                      排除以下关键词（可选）
                    </Label>
                    <Input
                      id="news-edit-task-exclude"
                      type="text"
                      value={editTaskExclude}
                      onChange={(e) => setEditTaskExclude(e.target.value)}
                      placeholder="如：流标, 废标, 已结束"
                    />
                  </div>
                </div>

                <div>
                  <div
                    className="mb-1.5 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div id="news-edit-task-sources-label" className="text-xs font-medium text-body">
                      指定内置招采站点（已选 {editTaskSources.length} / {catalog?.sources.length || 0}）
                    </div>
                    <Select value={editTaskSiteRegionFilter} onValueChange={setEditTaskSiteRegionFilter}>
                      <SelectTrigger aria-label="按地区筛选可选站点" size="sm" className="w-full md:w-auto">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">全部地区站点</SelectItem>
                        {regionList.map((reg) => (
                          <SelectItem key={reg.region} value={reg.region}>
                            {reg.region}（{reg.source_count} 站）
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div
                    role="group"
                    aria-labelledby="news-edit-task-sources-label"
                    className="grid max-h-45 grid-cols-1 gap-0.5 overflow-y-auto rounded-md border bg-card p-1.5 md:grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] md:gap-1.5 md:p-2.5"
                  >
                    {(catalog?.sources || [])
                      .filter(
                        (src) =>
                          editTaskSiteRegionFilter === 'all' ||
                          (src.region || '全国') === editTaskSiteRegionFilter,
                      )
                      .map((src) => {
                        const checked = editTaskSources.includes(src.id);
                        return (
                          <Label
                            className="min-w-0 cursor-pointer gap-1.5 rounded-sm px-1.5 text-xs font-normal hover:bg-muted max-md:min-h-9 pointer-coarse:min-h-9 md:p-1"
                            key={src.id}
                          >
                            <Checkbox
                              checked={checked}
                              onCheckedChange={() => toggleEditTaskSource(src.id)}
                            />
                            <span
                              className="truncate"
                              title={`[${src.region || '全国'}] ${src.name} (${src.industry})`}
                            >
                              [{src.region || '全国'}] {src.name}
                            </span>
                          </Label>
                        );
                      })}
                  </div>
                </div>

                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr]"
                >
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-edit-task-custom-sites" className="text-xs">
                      自定义监控网址（可选）
                    </Label>
                    <Input
                      id="news-edit-task-custom-sites"
                      type="text"
                      value={editTaskCustomSites}
                      onChange={(e) => setEditTaskCustomSites(e.target.value)}
                      placeholder="https://example.gov.cn/zbgg, https://..."
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="news-edit-task-webhook" className="text-xs">
                      群机器人推送地址（飞书 / 企微 / 钉钉，可选）
                    </Label>
                    <Input
                      id="news-edit-task-webhook"
                      type="url"
                      value={editTaskWebhook}
                      onChange={(e) => setEditTaskWebhook(e.target.value)}
                      placeholder="选填：https://open.feishu.cn/open-apis/bot/v2/hook/..."
                    />
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </DialogBody>

          {/* 弹窗固定底栏 */}
          <DialogFooter>
            <Button
              variant="secondary"
              type="button"
              onClick={closeEditModal}
              disabled={savingEditTask}
            >
              取消
            </Button>
            <Button
              variant="primary"
              type="button"
              onClick={() => void handleSaveEditTask()}
              disabled={savingEditTask}
            >
              {savingEditTask && (
                <Spinner className="size-3.5" aria-hidden="true" />
              )}
              <span>{savingEditTask ? '保存中...' : '保存修改'}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  };

  // ========== 删除监控任务二次确认弹窗 ==========
  const renderDeleteTaskModal = () => {
    if (!confirmDeleteTask) return null;
    const isDeleting = deletingTaskId === confirmDeleteTask.id;
    const closeConfirmModal = () => {
      if (isDeleting) return;
      setConfirmDeleteTask(null);
      setDeleteTaskError('');
    };
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) closeConfirmModal();
        }}
      >
        <DialogContent size="sm" dismissible={!isDeleting}>
          <DialogHeader>
            <DialogTitle className="inline-flex items-center gap-2 text-destructive">
              <AlertTriangle className="size-5" />
              <span>确认删除共享监控任务</span>
            </DialogTitle>
          </DialogHeader>

          <DialogBody className="flex flex-col gap-3">
            <div className="text-sm leading-relaxed text-foreground">
              确定要删除监控任务 <strong>「{confirmDeleteTask.name}」</strong> 吗？
            </div>
            <Alert variant="danger" size="sm">
              <AlertTriangle />
              <AlertDescription>
                <strong>删除监控任务将同时清理该任务已采集入库的共享标讯</strong>，操作不可撤销，且会影响团队全体成员。
              </AlertDescription>
            </Alert>
            {deleteTaskError && (
              <Alert variant="danger" size="sm">
                <AlertDescription>{deleteTaskError}</AlertDescription>
              </Alert>
            )}
          </DialogBody>

          <DialogFooter>
            <Button
              variant="secondary"
              type="button"
              onClick={closeConfirmModal}
              disabled={isDeleting}
            >
              取消
            </Button>
            <Button
              variant="danger"
              type="button"
              onClick={() => void handleConfirmDeleteTask()}
              disabled={isDeleting}
            >
              {isDeleting && <Spinner className="size-3.5" aria-hidden="true" />}
              <span>{isDeleting ? '删除中...' : '确认删除任务及标讯'}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  };

  // ========== 页面主结构 ==========
  return (
    <PageContainer>
      {/* 页面头部 */}
      <PageHeader
        title="资讯中心"
        description="全网招采商机发现、AI 挑标与一键立项"
        actions={<PageHelpGuide moduleKey="news" />}
      />

      {/* 后台一键立项实时进度横幅 */}
      {convertProgress && (
        <Card className="gap-0 border-primary-border bg-primary-soft px-4 py-3 md:py-3">
          <div
            className="mb-2 flex flex-wrap items-center justify-between gap-3"
          >
            <div className="inline-flex min-w-0 flex-[1_1_240px] items-center gap-2 text-sm font-semibold text-primary-strong">
              <Spinner className="size-4 shrink-0" aria-hidden="true" />
              <span>
                正在后台立项《{convertProgress.title}》：{convertProgress.message}
              </span>
            </div>
            <div className="inline-flex items-center gap-2.5 text-xs text-muted-foreground">
              <span className="tabular-nums">
                {Math.max(5, Math.min(99, Math.round(convertProgress.progress * 100)))}%
                {convertProgress.elapsedSeconds > 0 ? ` · 已耗时 ${convertProgress.elapsedSeconds}s` : ''}
              </span>
              <Button
                variant="soft"
                size="sm"
                type="button"
                onClick={() => void handleCancelConvert()}
                disabled={Boolean(cancellingTaskMap['convert'])}
              >
                {cancellingTaskMap['convert'] ? '取消中...' : '取消立项'}
              </Button>
            </div>
          </div>
          <Progress
            aria-label="立项进度"
            size="sm"
            value={Math.max(5, Math.min(99, Math.round(convertProgress.progress * 100)))}
          />
        </Card>
      )}

      {/* 后台一键立项完成横幅（跨 Tab 切回可见） */}
      {!convertProgress && completedConvertProject && (
        <Alert variant="success">
          <CheckCircle2 />
          <AlertDescription>
            {completedConvertProject.alreadyExists
              ? `《${completedConvertProject.name}》此前已立项，可直接进入招标解读`
              : `已为您完成《${completedConvertProject.name}》立项并拉取公开附件`}
            {completedConvertProject.warnings && completedConvertProject.warnings.length > 0
              ? `（提示：${completedConvertProject.warnings[0]}）`
              : ''}
          </AlertDescription>
          <AlertAction>
            <Button
              variant="primary"
              size="sm"
              type="button"
              onClick={() => {
                const target = completedConvertProject;
                setCompletedConvertProject(null);
                patchNewsSnapshot({ completedConvertProject: null });
                setCurrentProject(target.projectId);
                navigate('/interpret', {
                  state:
                    target.warnings && target.warnings.length > 0
                      ? { notices: target.warnings }
                      : undefined,
                });
              }}
            >
              <span>点击前往招标解读</span>
              <ArrowRight />
            </Button>
          </AlertAction>
          <AlertClose
            onClick={() => {
              setCompletedConvertProject(null);
              patchNewsSnapshot({ completedConvertProject: null });
            }}
            aria-label="关闭立项完成提示"
          />
        </Alert>
      )}

      {/* 四大核心标签页导航（悬停 Tooltip 完整说明数据来源与模块衔接） */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as NewsTab)}
        className="gap-3.5 md:gap-5"
      >
      <TabsList aria-label="资讯中心功能模块" className="w-full">
        {(
          [
            {
              key: 'notices' as NewsTab,
              label: '标讯库',
              count: noticesTotal as number | null,
              icon: <Search className="size-3.5" />,
              tip: '团队共享的已入库标讯，支持按地区、预算区间、公告类型筛选，以及 AI 挑标、导出 Excel 和一键立项。获取官网最新公告请到「源头直采」。',
            },
            {
              key: 'crawler' as NewsTab,
              label: '源头直采',
              count: null,
              icon: <Globe className="size-3.5" />,
              tip: '选择地区与关键词，实时到各地招采官网查找最新公告，去重后存入「标讯库」。',
            },
            {
              key: 'today-hot' as NewsTab,
              label: '今日热点/商机',
              count: hotStats.all_count,
              icon: <TrendingUp className="size-3.5" />,
              tip: '今日新入库的标讯，按关键词命中与 AI 匹配综合评分排序；「商机」为命中监控关键词或 AI 挑标高匹配的项目。',
            },
            {
              key: 'tasks' as NewsTab,
              label: '自动监控',
              count: tasks.length,
              icon: <Bell className="size-3.5" />,
              tip: '配置团队长期关注的地区、站点与筛选条件，后台定时自动更新最新标讯、去重入库并推送提醒。',
            },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.key;
          return (
            <Tooltip key={tab.key} title={tab.label} content={tab.tip} wrapperClassName="shrink-0">
              <TabsTrigger value={tab.key}>
                {tab.icon}
                <span>{tab.label}</span>
                {tab.count !== null && <TabsCount>{tab.count}</TabsCount>}
              </TabsTrigger>
            </Tooltip>
          );
        })}
      </TabsList>

      {/* 标签内容 */}
      <TabsContent value="notices">{activeTab === 'notices' && renderNoticesTab()}</TabsContent>
      <TabsContent value="crawler">{activeTab === 'crawler' && renderCrawlerTab()}</TabsContent>
      <TabsContent value="today-hot">{activeTab === 'today-hot' && renderTodayHotTab()}</TabsContent>
      <TabsContent value="tasks">{activeTab === 'tasks' && renderTasksTab()}</TabsContent>
      </Tabs>

      {/* 抽屉与弹窗 */}
      {renderDetailDrawer()}
      {renderManualModal()}
      {renderEditTaskModal()}
      {renderDeleteTaskModal()}
    </PageContainer>
  );
}
