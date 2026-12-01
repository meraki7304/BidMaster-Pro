import { Fragment, useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Newspaper,
  Plus,
  Trash2,
  Play,
  Loader2,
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
  ChevronLeft,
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
import Tooltip from '../components/common/Tooltip';

type NewsTab = 'notices' | 'crawler' | 'today-hot' | 'tasks';
type HotCategory = 'all' | 'hot' | 'business';
type BudgetRangeKey = '' | '0-100' | '100-500' | '500-2000' | '2000+';
type NoticeSortKey = 'pub_date' | 'relevance' | 'budget_desc';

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

const NEWS_SNAPSHOT_KEY = 'news:workspace';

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
  aiPickResult?: NoticeAIPickResponse | null;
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
      site: String(st.site || st.source_id || '采集源'),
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
    targetLabel: fallbackLabel || '全网招采平台采集',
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

function buildIntervalOptions(currentMinutes: number): Array<{ value: number; label: string }> {
  const safeVal = Math.max(5, Math.round(currentMinutes || 60));
  if (BASE_INTERVAL_OPTIONS.some((opt) => opt.value === safeVal)) {
    return BASE_INTERVAL_OPTIONS;
  }
  return [...BASE_INTERVAL_OPTIONS, { value: safeVal, label: `每 ${safeVal} 分钟` }].sort(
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
  if (m % 60 === 0) return `每 ${m / 60} 小时`;
  return `每 ${m} 分钟`;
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
    return '该官网需在网页端浏览检索，可点击右侧直达官网查看';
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

function getHotLevelMeta(score: number): { label: string; badgeClass: string; color: string } {
  if (score >= 0.8) {
    return { label: '高热商机', badgeClass: 'bm-badge-danger', color: 'var(--color-danger)' };
  }
  if (score >= 0.6) {
    return { label: '重点关注', badgeClass: 'bm-badge-warning', color: 'var(--color-warning)' };
  }
  if (score >= 0.4) {
    return { label: '推荐关注', badgeClass: 'bm-badge-primary', color: 'var(--color-primary)' };
  }
  return { label: '常规动态', badgeClass: 'bm-badge-neutral', color: 'var(--color-text-secondary)' };
}

function getKeywordMatchLabel(score: number): string {
  if (score >= 2.0) return '高';
  if (score >= 1.0) return '中';
  return '一般';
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
  { value: 'relevance', label: 'AI 匹配度优先' },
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

function getNoticeTypeStyle(noticeType?: string): { bg: string; color: string; border: string } {
  const t = noticeType || '';
  if (/(中标|成交|候选人|结果)/.test(t)) {
    return { bg: '#ecfdf5', color: '#047857', border: '#a7f3d0' };
  }
  if (/(更正|变更|流标|废标|中止|终止|澄清)/.test(t)) {
    return { bg: '#fff7ed', color: '#c2410c', border: '#fed7aa' };
  }
  return { bg: '#eff6ff', color: '#1d4ed8', border: '#bfdbfe' };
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
      <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', padding: '16px 0' }}>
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
        <div
          key={`tbl-${blockKey++}`}
          className="bm-table-wrap"
          style={{ margin: '14px 0' }}
        >
          <table className="bm-table">
            <thead>
              <tr>
                {Array.from({ length: colCount }).map((_, colIdx) => (
                  <th key={colIdx}>{headers[colIdx] || ''}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {Array.from({ length: colCount }).map((__, colIdx) => (
                    <td key={colIdx} style={{ wordBreak: 'break-word' }}>
                      {row[colIdx] || ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // 识别轻量标题行（Markdown # 或中文章节标号开头）
    const headingMatch = current.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      blocks.push(
        <div
          key={`hd-${blockKey++}`}
          style={{
            fontSize: level <= 2 ? '15.5px' : '14.5px',
            fontWeight: 700,
            color: 'var(--color-text)',
            marginTop: '16px',
            marginBottom: '8px',
            lineHeight: 1.45,
          }}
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
        key={`p-${blockKey++}`}
        style={{
          fontSize: '14px',
          lineHeight: 1.72,
          color: 'var(--color-text-body)',
          marginBottom: '12px',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {paraLines.join('\n')}
      </p>,
    );
  }

  return <div>{blocks}</div>;
}

export default function NewsPage() {
  const navigate = useNavigate();
  const { isMobile, isCompact } = useResponsive();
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
  const setActiveTab = useCallback((nextTab: NewsTab) => {
    setActiveTabState(nextTab);
    useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, { activeTab: nextTab });
  }, []);
  const [error, setError] = useState<string>('');
  const [toastMsg, setToastMsg] = useState<string>('');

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
  const [exportingExcel, setExportingExcel] = useState(false);
  const [onboardRegion, setOnboardRegion] = useState<string>('all');
  const [onboardKeywords, setOnboardKeywords] = useState<string>('');
  const [showAiPickPanel, setShowAiPickPanelState] = useState<boolean>(
    Boolean(initialNewsSnap?.showAiPickPanel || initialNewsSnap?.aiPickResult || initialNewsSnap?.aiPickLoading),
  );
  const setShowAiPickPanel = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setShowAiPickPanelState((prev) => {
      const val = typeof next === 'function' ? next(prev) : next;
      useTaskStore.getState().setPageSnapshot(NEWS_SNAPSHOT_KEY, { showAiPickPanel: val });
      return val;
    });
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
  const [aiPickResult, setAiPickResult] = useState<NoticeAIPickResponse | null>(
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
  const [hotRefreshing, setHotRefreshing] = useState<boolean>(
    Boolean(initialNewsSnap?.hotRefreshing || initialNewsSnap?.hotRefreshProgress),
  );
  const [hotRefreshProgress, setHotRefreshProgress] = useState<HotRefreshProgressState | null>(
    initialNewsSnap?.hotRefreshProgress ?? null,
  );
  const [hotStats, setHotStats] = useState({ total: 0, hot_count: 0, business_count: 0, date: '' });

  // ========== Tab 4: 定时监控任务 ==========
  const [tasks, setTasks] = useState<MonitorTaskItem[]>([]);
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

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const timer = window.setTimeout(() => setToastMsg(''), 4500);
    return () => window.clearTimeout(timer);
  }, [toastMsg]);

  useEffect(() => {
    try {
      localStorage.setItem(COMPANY_PROFILE_STORAGE_KEY, companyProfile);
    } catch {
      // 忽略受限存储环境
    }
  }, [companyProfile]);

  // ESC 关闭抽屉或弹窗（从最顶层弹窗依次关闭）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (confirmDeleteTask && !deletingTaskId) {
          setConfirmDeleteTask(null);
          setDeleteTaskError('');
        } else if (editingTask && !savingEditTask) {
          setEditingTask(null);
          setEditTaskError('');
        } else if (manualModalOpen && !manualSubmitting) {
          setManualModalOpen(false);
          setManualError('');
        } else if (drawerOpen) {
          closeDetailDrawer();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    closeDetailDrawer,
    confirmDeleteTask,
    deletingTaskId,
    drawerOpen,
    editingTask,
    manualModalOpen,
    manualSubmitting,
    savingEditTask,
  ]);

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
        setError(getApiErrorMessage(e, '检索标讯库失败'));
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
      setError(getApiErrorMessage(e, '加载监控任务失败'));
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
        hot_count: data.hot_count || 0,
        business_count: data.business_count || 0,
        date: data.date || '',
      });
    } catch (e) {
      if (!mountedRef.current || hotReqSeqRef.current !== seq) return;
      setError(getApiErrorMessage(e, '加载今日热点失败'));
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
            showToast(`「${targetLabel}」查找完成，新增入库 ${savedCount} 条`);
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
    [loadCatalog, loadNotices, patchNewsSnapshot, refreshUnfilteredLibraryTotal, showToast],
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
            const resultData = (task.result || {}) as NoticeAIPickResponse;
            if (resultData.success === false) {
              patchNewsSnapshot({
                aiPickLoading: false,
                aiPickTaskId: null,
                aiPickProgress: null,
              });
              setError(resultData.error || getLlmFailureFallback('AI 智能挑标'));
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
            showToast(`AI 智能挑标完成：评估 ${scanned} 条标讯，命中 ${matched} 条高匹配商机`);
            void loadNotices();
            return;
          }

          patchNewsSnapshot({
            aiPickLoading: false,
            aiPickTaskId: null,
            aiPickProgress: null,
          });
          if (task.status === 'cancelled') {
            showToast('AI 智能挑标任务已取消');
          } else {
            setError(task.error || getLlmFailureFallback('AI 智能挑标'));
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
    [getLlmFailureFallback, loadNotices, patchNewsSnapshot, setShowAiPickPanel, showToast],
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
                if (warnings.length > 0) {
                  showToast(`立项成功，部分附件提示：${warnings[0]}`);
                } else if (resultData.already_exists) {
                  showToast('该标讯已立项，已为您打开已有项目');
                }
                closeDetailDrawer();
                navigate('/interpret', {
                  state: warnings.length > 0 ? { notices: warnings } : undefined,
                });
              } else {
                showToast(`已为您完成《${projName}》立项并拉取附件，点击顶部横幅前往招标解读`);
              }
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
            showToast('一键立项任务已取消');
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
            setError(getApiErrorMessage(e, '取消 AI 智能挑标任务失败'));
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
      showToast(alreadyEnded ? 'AI 智能挑标任务已结束' : '已取消 AI 智能挑标任务');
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
      showToast(alreadyEnded ? '立项任务已结束' : '已取消立项任务');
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
            showToast('已取消刷新今日热点任务');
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
                showToast(`「${taskName}」更新完成：扫描 ${crawled} 条，新增入库 ${saved} 条`);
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
                showToast(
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
        );
      } else {
        showToast(
          alreadyEnded
            ? `任务「${entry?.taskName || '监控任务'}」的更新已结束`
            : `已取消任务「${entry?.taskName || '监控任务'}」的更新（已完成站点数据已保存）`,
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
                showToast(`后台查找「${label}」已完成，新增入库 ${savedCount} 条`);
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

      // 2. 恢复 news_ai_pick 后台 AI 智能挑标任务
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
              const resultData = (fullRes.data?.result || {}) as NoticeAIPickResponse;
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
                showToast(`后台 AI 智能挑标已完成：评估 ${scanned} 条，命中 ${matched} 条高匹配商机`);
                void loadNotices();
              } else {
                setError(resultData?.error || latestAiPick.error || getLlmFailureFallback('AI 智能挑标'));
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
              setError(latestAiPick.error || getLlmFailureFallback('AI 智能挑标'));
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
                showToast(`后台立项《${projName}》已完成，点击顶部横幅前往招标解读`);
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
              ? `正在采集任务「${taskName}」...`
              : `正在对任务「${taskName}」执行 AI 语义评分...`),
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
                    ? `正在采集任务「${taskName}」...`
                    : `正在对任务「${taskName}」执行 AI 语义评分...`),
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
                    : `后台任务「${taskName}」AI 语义过滤失败`),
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
          showToast(monitorCompletedSummaries.join('；'));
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

  // 每 60s 轻量检查内置自动巡检状态与定时任务更新（通过 ref 调用最新回调，避免随筛选条件频繁销毁重建）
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
              firstTitle ? `监控任务「${taskNames}」命中：${firstTitle}` : `监控任务「${taskNames}」自动巡检新增 ${added} 条标讯`,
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
      reportConvertError('该记录尚未入库，无法直接立项，请先从标讯搜索库中打开');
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
          showToast('该标讯正在后台立项中，已自动接续进度');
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
          if (warnings.length > 0) {
            showToast(`立项成功，部分附件提示：${warnings[0]}`);
          } else if ((res.data as { already_exists?: boolean }).already_exists) {
            showToast('该标讯已立项，已为您打开已有项目');
          }
          closeDetailDrawer();
          navigate('/interpret', {
            state: warnings.length > 0 ? { notices: warnings } : undefined,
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
      setError('请先填写本公司主营业务、核心产品与资质画像，再执行 AI 智能挑标');
      return;
    }
    const initProgress: AiPickProgressState = {
      taskId: '',
      progress: 0.08,
      message: '正在提交 AI 智能挑标任务...',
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
      const res = await newsApi.aiPickNotices(
        {
          company_profile: profile,
          threshold: aiMatchThreshold,
          limit: aiPickLimit,
          q: searchQ.trim() || undefined,
          source_id: searchSourceId || undefined,
          notice_type: searchNoticeType || undefined,
          area: searchArea || undefined,
          only_unexpired: searchOnlyUnexpired,
        },
        { asyncMode: true },
      );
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
          showToast('已有 AI 智能挑标任务正在后台执行，已自动接续进度');
        }
        await pollAiPickTask(taskId);
        return;
      }

      if (!res.data?.success) {
        patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
        if (mountedRef.current) {
          setAiPickLoading(false);
          setAiPickProgress(null);
          setError(res.data?.error || getLlmFailureFallback('AI 智能挑标'));
        }
        return;
      }
      patchNewsSnapshot({
        aiPickLoading: false,
        aiPickTaskId: null,
        aiPickProgress: null,
        aiPickResult: res.data,
        showAiPickPanel: true,
      });
      if (mountedRef.current) {
        setAiPickLoading(false);
        setAiPickProgress(null);
        setAiPickResult(res.data);
        const matched = res.data.matched_count ?? (res.data.items?.length || 0);
        const scanned = res.data.scanned_count ?? 0;
        showToast(`AI 智能挑标完成：评估 ${scanned} 条标讯，命中 ${matched} 条高匹配商机`);
        void loadNotices();
      }
    } catch (e) {
      patchNewsSnapshot({ aiPickLoading: false, aiPickTaskId: null, aiPickProgress: null });
      if (mountedRef.current) {
        setAiPickLoading(false);
        setAiPickProgress(null);
        setError(getApiErrorMessage(e, getLlmFailureFallback('AI 智能挑标')));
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

  const handleJumpToNoticesResetAll = () => {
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
    setActiveTab('notices');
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
        showToast('检测到相同公告已存在，已为您打开既有记录');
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
          : '已停止查找任务（已完成站点的标讯已保存在标讯搜索库）',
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
          showToast('已有查找任务在后台运行中，已自动接续实时进度');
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
        showToast(`「${targetLabel}」查找完成，新增入库 ${savedCount} 条`);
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
          showToast('今日热点正在后台刷新中，已自动接续实时进度');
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
    setEditingTask(task);
    setEditTaskName(task.name || '');
    setEditTaskKeywords(task.keywords || '');
    setEditTaskMustContain(task.must_contain_keywords || '');
    setEditTaskExclude(task.exclude_keywords || '');
    setEditTaskRegions(Array.isArray(task.regions) ? [...task.regions] : []);
    setEditTaskSources(builtinSites);
    setEditTaskSiteRegionFilter('all');
    setEditTaskCustomSites(customUrls.join(', '));
    setEditTaskLookback(task.lookback_hours ?? 72);
    setEditTaskMaxPages(task.max_pages ?? 2);
    setEditTaskInterval(task.interval_minutes ?? 60);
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
          showToast(`任务「${task.name}」正在后台更新中，已自动接续实时进度`);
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
          showToast(`「${task.name}」更新完成：扫描 ${crawled} 条，新增入库 ${saved} 条`);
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
    setTaskActionLabel('AI挑标中...');
    upsertMonitorTaskProgress(initProgress);
    patchNewsSnapshot({ runningTaskId: task.id, taskActionLabel: 'AI挑标中...' });
    setError('');
    try {
      const profile = companyProfile.trim();
      if (!profile) {
        showToast('提示：未填写企业画像，本次将按默认规则返回结果，建议先补充企业画像以提升精准度');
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
          showToast(`任务「${task.name}」正在后台执行 AI 挑标，已自动接续实时进度`);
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
          showToast(`AI 挑标完成，筛选出 ${filtered.length} 条高匹配商机`);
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
        showToast('该任务暂无已入库标讯，可先点击「立即更新」');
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
    const st = getNoticeTypeStyle(label);
    const badgeClass =
      st.color === '#047857'
        ? 'bm-badge bm-badge-success'
        : st.color === '#c2410c'
          ? 'bm-badge bm-badge-warning'
          : 'bm-badge bm-badge-primary';
    return <span className={badgeClass}>{label}</span>;
  };

  const getCategoryBadge = (category: string) => {
    if (category === 'hot') {
      return (
        <span className="bm-badge bm-badge-danger">
          <Flame size={11} /> 热点
        </span>
      );
    }
    if (category === 'business') {
      return (
        <span className="bm-badge bm-badge-primary">
          <Briefcase size={11} /> 商机
        </span>
      );
    }
    return <span className="bm-badge bm-badge-neutral">一般</span>;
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* 统一检索与多维筛选卡片 */}
        <div className="bm-card bm-card-pad">
          {/* 首行：核心关键词检索 + 单一主按钮 + 次级操作 */}
          <div className="bm-toolbar" style={{ marginBottom: '12px' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flex: isMobile ? '1 1 100%' : '1 1 340px',
                minWidth: 0,
                flexWrap: isMobile ? 'wrap' : undefined,
              }}
            >
              <div
                className="bm-search-box"
                style={{ flex: isMobile ? '1 1 100%' : 1, minWidth: isMobile ? 0 : '220px' }}
              >
                <span className="bm-search-icon">
                  <Search size={15} />
                </span>
                <input
                  type="text"
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSearchSubmit();
                  }}
                  placeholder="搜索公告标题、采购人、项目编号或正文关键词..."
                  className="bm-input"
                  style={{ paddingRight: searchQ ? '30px' : '12px' }}
                />
                {searchQ && (
                  <button
                    type="button"
                    aria-label="清空关键词"
                    onClick={() => {
                      setSearchQ('');
                      setSearchPage(1);
                      void loadNotices({ q: '', page: 1 });
                    }}
                    style={{
                      position: 'absolute',
                      right: '8px',
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--color-text-muted)',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      padding: '2px',
                    }}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={handleSearchSubmit}
                className="bm-btn bm-btn-primary"
              >
                <Search size={14} />
                <span>检索</span>
              </button>

              {(searchQ || activeFilterCount > 0) && (
                <button
                  type="button"
                  onClick={handleSearchReset}
                  className="bm-btn bm-btn-ghost"
                >
                  <RotateCcw size={14} />
                  <span>重置</span>
                </button>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => setShowAiPickPanel((prev) => !prev)}
                className="bm-btn bm-btn-soft"
                aria-expanded={showAiPickPanel}
              >
                <Sparkles size={14} />
                <span>AI 智能挑标</span>
                {showAiPickPanel ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>

              <button
                type="button"
                onClick={() => void handleExportExcel()}
                disabled={exportingExcel || noticesTotal === 0}
                className="bm-btn bm-btn-secondary"
              >
                {exportingExcel ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Download size={14} />
                )}
                <span>{exportingExcel ? '导出中...' : '导出 Excel'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowPortalNav((prev) => !prev)}
                className={`bm-btn ${showPortalNav ? 'bm-btn-soft' : 'bm-btn-ghost'}`}
                aria-expanded={showPortalNav}
              >
                <Compass size={14} />
                <span>官网直达 ({catalog?.sources.length || 0} 站)</span>
                {showPortalNav ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>

              <button
                type="button"
                onClick={() => openPasteImportModal()}
                className="bm-btn bm-btn-secondary"
              >
                <ClipboardPaste size={14} />
                <span>粘贴网页公告导入</span>
              </button>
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(100%, 176px), 1fr))',
                    gap: '10px',
                    alignItems: 'center',
                  }}
                >
                  <select
                    aria-label="按所属地区筛选标书"
                    value={searchArea}
                    onChange={(e) => {
                      setSearchArea(e.target.value);
                      setSearchPage(1);
                      void loadNotices({ area: e.target.value, page: 1 });
                    }}
                    className="bm-select"
                    style={{
                      borderColor: searchArea ? 'var(--color-primary-border)' : undefined,
                      fontWeight: searchArea ? 600 : undefined,
                    }}
                  >
                    <option value="">所属地区：全部（全国及各省市）</option>
                    {(catalog?.provinces || []).map((p) => (
                      <option key={p} value={p}>
                        所属地区：{p}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="按公告类型筛选"
                    value={searchNoticeType}
                    onChange={(e) => {
                      setSearchNoticeType(e.target.value);
                      setSearchPage(1);
                      void loadNotices({ notice_type: e.target.value, page: 1 });
                    }}
                    className="bm-select"
                  >
                    <option value="">全部公告类型</option>
                    {(catalog?.notice_types || []).map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="按预算范围筛选"
                    value={searchBudgetRange}
                    onChange={(e) => {
                      const nextRange = e.target.value as BudgetRangeKey;
                      setSearchBudgetRange(nextRange);
                      setSearchPage(1);
                      void loadNotices({ budget_range: nextRange, page: 1 });
                    }}
                    className="bm-select"
                  >
                    {BUDGET_RANGE_OPTIONS.map((opt) => (
                      <option key={opt.value || 'all'} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={() => setShowMoreNoticeFilters((prev) => !prev)}
                    aria-expanded={showMoreNoticeFilters}
                    className={`bm-btn ${showMoreNoticeFilters || extraFilterCount > 0 ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                    style={{ height: 'var(--control-height)', justifyContent: 'center' }}
                  >
                    <Filter size={13} />
                    <span>更多筛选</span>
                    {extraFilterCount > 0 && (
                      <span className="bm-tab-count">{extraFilterCount}</span>
                    )}
                    {showMoreNoticeFilters ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                </div>

                {showMoreNoticeFilters && (
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(100%, 168px), 1fr))',
                      gap: '10px',
                      alignItems: 'center',
                      padding: '10px 12px',
                      borderRadius: 'var(--radius-md)',
                      background: 'var(--color-surface-subtle)',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <select
                      aria-label="按采集站点筛选"
                      value={searchSourceId}
                      onChange={(e) => {
                        setSearchSourceId(e.target.value);
                        setSearchPage(1);
                        void loadNotices({ source_id: e.target.value, page: 1 });
                      }}
                      className="bm-select"
                    >
                      <option value="">全部招采站点 ({filteredSourceOptions.length} 站)</option>
                      {filteredSourceOptions.map((s) => (
                        <option key={s.id} value={s.id}>
                          [{s.region || '全国'}] {s.name}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="标讯排序方式"
                      value={searchSortBy}
                      onChange={(e) => {
                        const nextSort = e.target.value as NoticeSortKey;
                        setSearchSortBy(nextSort);
                        setSearchPage(1);
                        void loadNotices({ sort_by: nextSort, page: 1 });
                      }}
                      className="bm-select"
                    >
                      {SORT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          排序：{opt.label}
                        </option>
                      ))}
                    </select>

                    <label
                      style={{
                        height: 'var(--control-height)',
                        padding: '0 12px',
                        borderRadius: 'var(--radius-md)',
                        border: `1px solid ${searchOnlyUnexpired ? 'var(--color-primary-border)' : 'var(--color-border-strong)'}`,
                        background: searchOnlyUnexpired ? 'var(--color-primary-light)' : 'var(--color-surface)',
                        color: searchOnlyUnexpired ? 'var(--color-primary-hover)' : 'var(--color-text-body)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '13px',
                        fontWeight: searchOnlyUnexpired ? 600 : 400,
                        cursor: 'pointer',
                        userSelect: 'none',
                        transition: 'all var(--transition-fast)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={searchOnlyUnexpired}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setSearchOnlyUnexpired(checked);
                          setSearchPage(1);
                          void loadNotices({ only_unexpired: checked, page: 1 });
                        }}
                      />
                      <span>隐藏已截止</span>
                    </label>

                    <label
                      style={{
                        height: 'var(--control-height)',
                        padding: '0 12px',
                        borderRadius: 'var(--radius-md)',
                        border: `1px solid ${searchHasAnnex ? 'var(--color-primary-border)' : 'var(--color-border-strong)'}`,
                        background: searchHasAnnex ? 'var(--color-primary-light)' : 'var(--color-surface)',
                        color: searchHasAnnex ? 'var(--color-primary-hover)' : 'var(--color-text-body)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                        fontSize: '13px',
                        fontWeight: searchHasAnnex ? 600 : 400,
                        cursor: 'pointer',
                        userSelect: 'none',
                        transition: 'all var(--transition-fast)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={searchHasAnnex}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setSearchHasAnnex(checked);
                          setSearchPage(1);
                          void loadNotices({ has_annex: checked, page: 1 });
                        }}
                      />
                      <span>仅看含公开附件</span>
                    </label>
                  </div>
                )}
              </div>
            );
          })()}

          {/* 监控任务筛选状态条 */}
          {searchTaskId && (
            <div
              style={{
                marginTop: '10px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <span className="bm-badge bm-badge-primary">
                <span>已按监控任务筛选</span>
                <button
                  type="button"
                  onClick={() => {
                    setSearchTaskId('');
                    setSearchPage(1);
                    void loadNotices({ task_id: '', page: 1 });
                  }}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    padding: 0,
                  }}
                  title="清除任务筛选"
                >
                  <X size={12} />
                </button>
              </span>
            </div>
          )}

          {/* 渐进式披露：全国及各省市官方招投标网站直达导航（按地区分组） */}
          {showPortalNav && (
            <div
              style={{
                marginTop: '14px',
                paddingTop: '14px',
                borderTop: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                  官方招采网站直达导航（按地区 · 共 {allSources.length} 站）
                </span>
                <span className="bm-section-meta">
                  点击直达官网查看，复制正文后可点击「粘贴网页公告导入」入库
                </span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                <button
                  type="button"
                  onClick={() => setPortalNavRegion('all')}
                  className={`bm-btn bm-btn-sm ${portalNavRegion === 'all' ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                >
                  全部地区 ({allSources.length})
                </button>
                {regionList.map((reg) => (
                  <button
                    key={reg.region}
                    type="button"
                    onClick={() => setPortalNavRegion(reg.region)}
                    className={`bm-btn bm-btn-sm ${portalNavRegion === reg.region ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                  >
                    {reg.region} ({reg.source_count})
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxHeight: '300px', overflowY: 'auto', paddingRight: '4px' }}>
                {(portalNavRegion === 'all' ? regionList : regionList.filter((r) => r.region === portalNavRegion)).map((reg) => {
                  const regSources = allSources.filter((s) => (s.region || '全国') === reg.region);
                  if (regSources.length === 0) return null;
                  return (
                    <div
                      key={reg.region}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '88px minmax(0, 1fr)',
                        gap: isMobile ? '6px' : '10px',
                        alignItems: 'start',
                      }}
                    >
                      <span
                        className="bm-badge bm-badge-primary"
                        style={{
                          justifyContent: 'center',
                          height: '26px',
                          marginTop: '2px',
                          justifySelf: isMobile ? 'start' : undefined,
                        }}
                      >
                        <MapPin size={11} /> {reg.region}
                      </span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {regSources.map((src) => (
                          <button
                            key={src.id}
                            type="button"
                            onClick={() => openExternalUrl(src.home_url || src.origin)}
                            title={`在系统默认浏览器打开：${src.home_url || src.origin}`}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                          >
                            <span>{src.name}</span>
                            <ExternalLink size={11} color="var(--color-text-muted)" />
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 紧贴搜索栏下方的 AI 智能挑标折叠卡片 */}
        {showAiPickPanel && (
          <div className="bm-card bm-card-pad" style={{ position: 'relative', overflow: 'hidden' }}>
            <div
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                bottom: 0,
                width: '3px',
                background: 'var(--color-primary)',
              }}
            />
            <div className="bm-card-header" style={{ marginBottom: '12px' }}>
              <h3 className="bm-section-title">
                <Sparkles size={16} color="var(--color-primary)" />
                <span>AI 智能挑标</span>
              </h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <label style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <span>匹配阈值</span>
                  <select
                    value={aiMatchThreshold}
                    onChange={(e) => setAiMatchThreshold(Number(e.target.value))}
                    className="bm-select bm-select-sm"
                    style={{ width: 'auto' }}
                  >
                    {buildThresholdOptions(aiMatchThreshold).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <span>扫描上限</span>
                  <select
                    value={aiPickLimit}
                    onChange={(e) => setAiPickLimit(Number(e.target.value))}
                    className="bm-select bm-select-sm"
                    style={{ width: 'auto' }}
                  >
                    <option value={20}>20 条</option>
                    <option value={30}>30 条</option>
                    <option value={50}>50 条</option>
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => setShowAiPickPanel(false)}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  title="收起 AI 智能挑标"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div style={{ marginBottom: '12px' }}>
              <label className="bm-label" style={{ fontSize: '12.5px' }}>
                企业业务与资质画像
              </label>
              <textarea
                rows={3}
                value={companyProfile}
                onChange={(e) => setCompanyProfile(e.target.value)}
                placeholder="如：主营智慧园区、算力中心与电力物联网，具备电子与智能化一级资质，关注 200 万以上项目"
                className="bm-textarea"
                style={{ minHeight: '72px' }}
              />
            </div>

            <div className="bm-toolbar">
              <span className="bm-section-meta">
                按上方当前筛选条件评估待选标讯
              </span>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                {aiPickResult && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchSortBy('relevance');
                      setSearchPage(1);
                      void loadNotices({ sort_by: 'relevance', page: 1 });
                    }}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <span>主列表按 AI 匹配度排序</span>
                    <ArrowRight size={12} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleAiPickNotices()}
                  disabled={aiPickLoading}
                  className="bm-btn bm-btn-primary"
                >
                  {aiPickLoading ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Sparkles size={14} />
                  )}
                  <span>{aiPickLoading ? 'AI 评估挑标中...' : '按当前筛选条件 AI 挑标'}</span>
                </button>
              </div>
            </div>

            {/* AI 智能挑标实时进度条 */}
            {aiPickLoading && aiPickProgress && (
              <div
                style={{
                  marginTop: '12px',
                  padding: '12px 14px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--color-primary-border, rgba(37, 99, 235, 0.22))',
                  background: 'var(--color-primary-light, rgba(37, 99, 235, 0.06))',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                    marginBottom: '8px',
                  }}
                >
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0, fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)' }}>
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
                    <span>{aiPickProgress.message}</span>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {Math.max(5, Math.min(99, Math.round(aiPickProgress.progress * 100)))}%
                      {aiPickProgress.elapsedSeconds > 0 ? ` · 已耗时 ${aiPickProgress.elapsedSeconds}s` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCancelAiPick()}
                      disabled={Boolean(cancellingTaskMap['ai_pick'])}
                      className="bm-btn bm-btn-soft bm-btn-sm"
                      style={{ height: '24px', padding: '0 10px' }}
                    >
                      {cancellingTaskMap['ai_pick'] ? '取消中...' : '取消挑标'}
                    </button>
                  </div>
                </div>
                <div
                  style={{
                    width: '100%',
                    height: '6px',
                    borderRadius: '999px',
                    background: 'var(--color-border)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(5, Math.min(99, Math.round(aiPickProgress.progress * 100)))}%`,
                      height: '100%',
                      background: 'var(--color-primary)',
                      transition: 'width 260ms ease',
                    }}
                  />
                </div>
              </div>
            )}

            {/* AI 挑标高匹配商机即时结果 */}
            {aiPickResult && (
              <div style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px solid var(--color-border)' }}>
                <div
                  className={`bm-callout ${(aiPickResult.items?.length || 0) > 0 ? 'bm-callout-success' : 'bm-callout-info'}`}
                  style={{ marginBottom: '12px', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flex: '1 1 240px', minWidth: 0 }}>
                    <Sparkles size={14} style={{ flexShrink: 0 }} />
                    <span>
                      本次共评估 <strong>{aiPickResult.scanned_count ?? 0}</strong> 条标讯，命中{' '}
                      <strong>{aiPickResult.matched_count ?? aiPickResult.items?.length ?? 0}</strong> 条高匹配商机
                      （阈值 ≥ {Math.round((aiPickResult.threshold ?? aiMatchThreshold) * 100)}%）
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setAiPickResult(null);
                      patchNewsSnapshot({ aiPickResult: null });
                    }}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ height: '24px' }}
                  >
                    收起结果
                  </button>
                </div>

                {aiPickResult.items && aiPickResult.items.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {aiPickResult.items.map((item) => {
                      const aiReason = getRelevanceReason(item);
                      const isConverting = convertingId === item.id;
                      return (
                        <div
                          key={item.id}
                          className="bm-card"
                          style={{
                            padding: '13px 16px',
                            boxShadow: 'none',
                            borderLeft: '3px solid var(--color-success)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: '14px',
                            flexWrap: 'wrap',
                          }}
                        >
                          <div style={{ flex: isMobile ? '1 1 100%' : '1 1 360px', minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' }}>
                              <span
                                className="bm-badge bm-badge-success"
                                style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                              >
                                <Sparkles size={11} /> AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                              </span>
                              {renderNoticeTypeBadge(item.notice_type)}
                              {item.area && <span className="bm-badge bm-badge-neutral">{item.area}</span>}
                              {item.budget && (
                                <span
                                  className="bm-badge bm-badge-warning"
                                  style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                                >
                                  预算：{item.budget}
                                </span>
                              )}
                              {item.pub_date && (
                                <span className="bm-section-meta" style={{ fontVariantNumeric: 'tabular-nums' }}>
                                  {item.pub_date}
                                </span>
                              )}
                            </div>

                            <button
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                              style={{
                                background: 'none',
                                border: 'none',
                                padding: 0,
                                textAlign: 'left',
                                cursor: 'pointer',
                                fontSize: '14px',
                                fontWeight: 600,
                                color: 'var(--color-text)',
                                lineHeight: 1.45,
                              }}
                            >
                              {item.title}
                            </button>

                            {aiReason && (
                              <div
                                style={{
                                  marginTop: '6px',
                                  padding: '6px 10px',
                                  borderRadius: 'var(--radius-sm)',
                                  background: 'var(--color-success-light)',
                                  border: '1px solid var(--color-success-border)',
                                  fontSize: '12.5px',
                                  color: '#065f46',
                                  lineHeight: 1.5,
                                }}
                              >
                                <strong>AI 推荐理由：</strong>
                                {aiReason}
                              </div>
                            )}

                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '5px', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                              {item.purchaser && <span>采购人：{item.purchaser}</span>}
                              {item.tender_end_time && (
                                <span style={{ color: 'var(--color-danger)' }}>截止：{item.tender_end_time}</span>
                              )}
                              {item.source && <span>来源：{item.source}</span>}
                            </div>
                          </div>

                          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              <Eye size={12} />
                              <span>详情</span>
                            </button>
                            {canCreateProject && (
                              <button
                                type="button"
                                onClick={() => void handleConvertToProject(item, true)}
                                disabled={Boolean(convertingId)}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                              >
                                {isConverting ? (
                                  <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                                ) : (
                                  <FolderPlus size={12} />
                                )}
                                <span>{isConverting ? '立项中...' : '一键立项'}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 检索结果主体列表 */}
        <div className="bm-card bm-card-pad">
          <div
            className="bm-card-header"
            style={{
              paddingBottom: '12px',
              borderBottom: '1px solid var(--color-border)',
              marginBottom: '14px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
              <h3 className="bm-section-title">
                <Newspaper size={16} color="var(--color-primary)" />
                <span>标讯公告列表</span>
              </h3>
              <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {searchQ.trim() || activeFilterCount > 0
                  ? libraryTotalCount !== null
                    ? `筛选命中 ${noticesTotal} 条 / 库内共 ${libraryTotalCount} 条`
                    : `筛选命中 ${noticesTotal} 条`
                  : `共 ${noticesTotal} 条`}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void loadNotices()}
              disabled={noticesLoading}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RefreshCw
                size={13}
                style={noticesLoading ? { animation: 'spin 1s linear infinite' } : undefined}
              />
              <span>刷新</span>
            </button>
          </div>

          {noticesLoading ? (
            <div className="bm-empty" style={{ padding: '52px 20px' }}>
              <Loader2 size={24} color="var(--color-primary)" style={{ animation: 'spin 1s linear infinite', marginBottom: '10px' }} />
              <div style={{ fontSize: '13px' }}>正在检索招投标公告...</div>
            </div>
          ) : notices.length === 0 ? (
            (searchQ.trim() || activeFilterCount > 0) ? (
              <div className="bm-empty" style={{ padding: '48px 20px' }}>
                <Search size={36} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
                <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                  当前筛选条件下暂无匹配标讯
                </div>
                <div style={{ fontSize: '13px', maxWidth: '520px', marginBottom: '18px', color: 'var(--color-text-secondary)' }}>
                  库内已保存 {libraryTotalCount ?? 0} 条共享标讯，可尝试清空筛选条件重新查看，或带着当前关键词前往「源头直采」实时查找官网最新公告。
                </div>
                <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    onClick={handleSearchReset}
                    className="bm-btn bm-btn-primary"
                  >
                    <RotateCcw size={14} />
                    <span>一键清空筛选</span>
                  </button>
                  <button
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
                    className="bm-btn bm-btn-secondary"
                  >
                    <Globe size={14} />
                    <span>去源头直采查找最新标讯</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="bm-empty" style={{ padding: '40px 20px' }}>
                <Newspaper size={36} color="var(--color-primary)" style={{ marginBottom: '10px' }} />
                <div style={{ fontSize: '16px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                  标讯库还是空的，30 秒获取第一批招标商机
                </div>
                <div style={{ fontSize: '13px', maxWidth: '540px', marginBottom: '18px', color: 'var(--color-text-secondary)' }}>
                  选择关注省市并填写 1~2 个核心业务词，系统将自动前往官方招采平台查找最新公告并存入团队共享标讯池。
                </div>
                <div
                  className="bm-card bm-card-pad-sm"
                  style={{
                    width: 'min(620px, 100%)',
                    textAlign: 'left',
                    background: 'var(--color-surface-subtle)',
                    marginBottom: '14px',
                    boxShadow: 'none',
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '160px minmax(0, 1fr) auto',
                      gap: '10px',
                      alignItems: 'end',
                    }}
                  >
                    <div>
                      <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                        ① 关注地区
                      </label>
                      <select
                        value={onboardRegion}
                        onChange={(e) => setOnboardRegion(e.target.value)}
                        className="bm-select"
                      >
                        <option value="all">全国核心精选源</option>
                        {regionList.map((reg) => (
                          <option key={reg.region} value={reg.region}>
                            {reg.region}（{reg.source_count} 站）
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                        ② 核心业务关键词（可选）
                      </label>
                      <input
                        type="text"
                        value={onboardKeywords}
                        onChange={(e) => setOnboardKeywords(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !crawlingTarget && (catalog?.sources.length || 0) > 0) {
                            handleQuickOnboardCrawl();
                          }
                        }}
                        placeholder="如：智慧园区, 弱电, 医疗设备（留空查最新全部）"
                        className="bm-input"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleQuickOnboardCrawl}
                      disabled={Boolean(crawlingTarget) || (catalog?.sources.length || 0) === 0}
                      className="bm-btn bm-btn-primary"
                    >
                      <Zap size={14} />
                      <span>立即获取标讯</span>
                    </button>
                  </div>
                </div>
                <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    onClick={() => setShowPortalNav(true)}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <Compass size={13} />
                    <span>官网直达导航</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openPasteImportModal()}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <ClipboardPaste size={13} />
                    <span>粘贴网页公告导入</span>
                  </button>
                </div>
              </div>
            )
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {notices.map((item) => {
                const isConverting = convertingId === item.id;
                const isConfirmDelete = confirmDeleteId === item.id;
                const isDeleting = deletingNoticeId === item.id;
                const aiReason = getRelevanceReason(item);
                return (
                  <div
                    key={item.id}
                    className="bm-card"
                    style={{
                      padding: '15px 18px',
                      boxShadow: 'none',
                      borderLeft: item.relevance_score >= 0.6 ? '3px solid var(--color-success)' : undefined,
                      transition: 'border-color var(--transition-fast)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: '16px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ flex: isMobile ? '1 1 100%' : '1 1 420px', minWidth: 0 }}>
                        {/* 元信息标签行 */}
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            flexWrap: 'wrap',
                            marginBottom: '7px',
                          }}
                        >
                          {renderNoticeTypeBadge(item.notice_type)}
                          {item.area && (
                            <span
                              className={`bm-badge ${item.area !== '全国' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                              style={{ fontWeight: 600 }}
                            >
                              <MapPin size={11} /> {item.area}
                            </span>
                          )}
                          {item.relevance_score > 0 && (
                            <span
                              className={`bm-badge ${item.relevance_score >= 0.6 ? 'bm-badge-success' : 'bm-badge-primary'}`}
                              style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                            >
                              <Sparkles size={11} /> AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                            </span>
                          )}
                          {item.industry && (
                            <span className="bm-badge bm-badge-neutral">{item.industry}</span>
                          )}
                          {item.has_annex && (
                            <span className="bm-badge bm-badge-primary">
                              <Paperclip size={11} /> 含附件{item.file_urls?.length ? ` (${item.file_urls.length})` : ''}
                            </span>
                          )}
                          {item.pub_date && (
                            <span
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-muted)',
                                marginLeft: 'auto',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              <Clock size={12} /> 发布：{item.pub_date}
                            </span>
                          )}
                        </div>

                        {/* 标题 */}
                        <div style={{ marginBottom: '8px' }}>
                          <button
                            type="button"
                            onClick={() => void openNoticeDrawer(item)}
                            style={{
                              background: 'none',
                              border: 'none',
                              padding: 0,
                              textAlign: 'left',
                              cursor: 'pointer',
                              fontSize: '14.5px',
                              fontWeight: 600,
                              color: 'var(--color-text)',
                              lineHeight: 1.48,
                            }}
                          >
                            {item.title}
                          </button>
                        </div>

                        {/* 关键商务要素行 */}
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            gap: '10px',
                            fontSize: '12.5px',
                            marginBottom: item.brief_text ? '8px' : '0',
                          }}
                        >
                          {item.budget && (
                            <span
                              className="bm-badge bm-badge-warning"
                              style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                            >
                              {item.budget_label ? `${item.budget_label}：` : '预算/限价：'}
                              {item.budget}
                            </span>
                          )}
                          {item.winning_amount && (
                            <span
                              className="bm-badge bm-badge-success"
                              style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                            >
                              中标金额：{item.winning_amount}
                            </span>
                          )}
                          {item.tender_end_time && (
                            <span
                              style={{
                                color: 'var(--color-danger)',
                                fontWeight: 500,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              <Clock size={12} /> 截止：{item.tender_end_time}
                            </span>
                          )}
                          {item.purchaser && (
                            <span
                              style={{
                                color: 'var(--color-text-body)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                              }}
                            >
                              <Building2 size={12} color="var(--color-text-muted)" />
                              {item.purchaser}
                            </span>
                          )}
                          {item.project_code && (
                            <span
                              style={{
                                color: 'var(--color-text-secondary)',
                                fontFamily: 'var(--font-mono)',
                                fontSize: '12px',
                              }}
                            >
                              {item.project_code}
                            </span>
                          )}
                          {item.source && (
                            <span style={{ color: 'var(--color-text-muted)' }}>
                              来源：{item.source}
                            </span>
                          )}
                        </div>

                        {aiReason && (
                          <div
                            style={{
                              fontSize: '12.5px',
                              color: '#065f46',
                              background: 'var(--color-success-light)',
                              border: '1px solid var(--color-success-border)',
                              borderRadius: 'var(--radius-sm)',
                              padding: '5px 10px',
                              marginBottom: item.brief_text ? '7px' : '0',
                              lineHeight: 1.5,
                            }}
                          >
                            <strong>AI 推荐理由：</strong>
                            {aiReason}
                          </div>
                        )}

                        {item.brief_text && (
                          <div
                            style={{
                              fontSize: '12.5px',
                              color: 'var(--color-text-secondary)',
                              lineHeight: 1.6,
                              display: '-webkit-box',
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: 'vertical',
                              overflow: 'hidden',
                            }}
                          >
                            {item.brief_text}
                          </div>
                        )}
                      </div>

                      {/* 行级操作列（清晰主次层级） */}
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: isMobile ? 'row' : 'column',
                          flexWrap: isMobile ? 'wrap' : undefined,
                          justifyContent: isMobile ? 'space-between' : undefined,
                          gap: isMobile ? '8px' : '6px',
                          alignItems: isMobile ? 'center' : 'flex-end',
                          width: isMobile ? '100%' : undefined,
                          paddingTop: isMobile ? '8px' : undefined,
                          borderTop: isMobile ? '1px solid var(--color-surface-muted)' : undefined,
                          flexShrink: 0,
                        }}
                      >
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={() => void openNoticeDrawer(item)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                          >
                            <Eye size={13} />
                            <span>公告详情</span>
                          </button>

                          {canCreateProject && (
                            <button
                              type="button"
                              onClick={() => void handleConvertToProject(item, true)}
                              disabled={Boolean(convertingId)}
                              className="bm-btn bm-btn-soft bm-btn-sm"
                            >
                              {isConverting ? (
                                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                              ) : (
                                <FolderPlus size={13} />
                              )}
                              <span>{isConverting ? '立项中...' : '一键立项'}</span>
                            </button>
                          )}
                        </div>

                        <div style={{ display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap' }}>
                          {isPublicExternalUrl(item.url) && (
                            <button
                              type="button"
                              onClick={() => openExternalUrl(item.url)}
                              className="bm-btn bm-btn-ghost bm-btn-sm"
                            >
                              <ExternalLink size={12} />
                              <span>查看官网原文</span>
                            </button>
                          )}

                          {canManageNews && (
                            isConfirmDelete ? (
                              <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteNotice(item.id)}
                                  disabled={isDeleting}
                                  className="bm-btn bm-btn-danger bm-btn-sm"
                                >
                                  {isDeleting ? '删除中' : '确认删除'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="bm-btn bm-btn-secondary bm-btn-sm"
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(item.id)}
                                title="删除该条标讯"
                                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                                style={{ color: 'var(--color-text-muted)' }}
                              >
                                <Trash2 size={13} />
                              </button>
                            )
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 底部分页器 */}
          <div
            className="bm-toolbar"
            style={{
              marginTop: '16px',
              paddingTop: '14px',
              borderTop: '1px solid var(--color-border)',
              fontSize: '12.5px',
              color: 'var(--color-text-secondary)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontVariantNumeric: 'tabular-nums' }}>
              <span>
                共 {noticesTotal} 条，第 {searchPage} / {totalPages} 页
              </span>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <span>每页</span>
                <select
                  value={searchPageSize}
                  onChange={(e) => handlePageSizeChange(Number(e.target.value))}
                  className="bm-select bm-select-sm"
                  style={{ width: 'auto' }}
                >
                  <option value={10}>10 条</option>
                  <option value={20}>20 条</option>
                  <option value={50}>50 条</option>
                </select>
              </label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                onClick={() => handlePageChange(searchPage - 1)}
                disabled={searchPage <= 1 || noticesLoading}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <ChevronLeft size={13} />
                <span>上一页</span>
              </button>
              <button
                type="button"
                onClick={() => handlePageChange(searchPage + 1)}
                disabled={searchPage >= totalPages || noticesLoading}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <span>下一页</span>
                <ChevronRight size={13} />
              </button>
            </div>
          </div>
        </div>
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* 顶部定向查找控制面板（聚焦 3 步快速查找，75 站网格默认收起） */}
        <div className="bm-card bm-card-pad">
          <div className="bm-card-header" style={{ alignItems: 'center', marginBottom: '12px' }}>
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
              <h3 className="bm-section-title">
                <Globe size={16} color="var(--color-primary)" />
                <span>源头直采 · 查找官网最新标讯</span>
              </h3>
              <div className="bm-section-meta" style={{ marginTop: '4px' }}>
                ① 选地区 → ② 填 1~2 个核心词 → ③ 立即查找最新标讯（自动去重并存入团队共享标讯库）
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              {openBreakerCount > 0 && (
                <button
                  type="button"
                  onClick={() => void handleResetBreaker()}
                  disabled={resettingBreakerId === '__all__'}
                  className="bm-btn bm-btn-danger bm-btn-sm"
                >
                  <RotateCcw size={13} />
                  <span>重试受限站点 ({openBreakerCount})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleDirectCrawlRegion(crawlerRegionFilter, currentRegionLabel)}
                disabled={isBusy || sources.length === 0}
                className="bm-btn bm-btn-primary"
              >
                {crawlingTarget === `region:${crawlerRegionFilter}` ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Zap size={14} />
                )}
                <span>
                  {crawlingTarget === `region:${crawlerRegionFilter}`
                    ? '正在查找最新标讯...'
                    : `立即查找最新标讯（${currentRegionLabel}）`}
                </span>
              </button>
            </div>
          </div>

          {/* ① 地区范围切换分段栏 */}
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
            <span
              className="bm-section-meta"
              style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px', paddingTop: isMobile ? '2px' : '7px' }}
            >
              <MapPin size={13} color="var(--color-primary)" />
              <span>① 选择地区</span>
            </span>
            <div
              className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
              role="tablist"
              aria-label="按地区筛选招采官网"
              style={
                isMobile
                  ? {
                      width: '100%',
                      maxWidth: '100%',
                      overflowX: 'auto',
                      flexWrap: 'nowrap',
                      whiteSpace: 'nowrap',
                    }
                  : { flexWrap: 'wrap', flex: 1 }
              }
            >
              <button
                type="button"
                role="tab"
                aria-selected={crawlerRegionFilter === 'all'}
                onClick={() => setCrawlerRegionFilter('all')}
                className={`bm-segmented-item${crawlerRegionFilter === 'all' ? ' is-active' : ''}`}
              >
                <span>全部地区</span>
                <span className="bm-tab-count">{sources.length}</span>
              </button>
              {regionList.map((reg) => {
                const active = crawlerRegionFilter === reg.region;
                return (
                  <button
                    key={reg.region}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setCrawlerRegionFilter(reg.region)}
                    className={`bm-segmented-item${active ? ' is-active' : ''}`}
                  >
                    <span>{reg.region}</span>
                    <span className="bm-tab-count">{reg.source_count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* ② 关键词与查找时间范围 */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'minmax(170px, 210px) minmax(0, 1fr) auto',
              gap: '12px',
              alignItems: 'end',
              marginBottom: '8px',
            }}
          >
            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                发布时间范围
              </label>
              <select
                value={crawlLookbackHours}
                onChange={(e) => setCrawlLookbackHours(Number(e.target.value))}
                className="bm-select"
              >
                {spanOptions.map((sp) => (
                  <option key={sp.code} value={sp.hours}>
                    {sp.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px', fontWeight: 600 }}>
                ② 包含以下任一关键词
              </label>
              <input
                type="text"
                value={crawlKeywords}
                onChange={(e) => setCrawlKeywords(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isBusy && sources.length > 0) {
                    void handleDirectCrawlRegion(crawlerRegionFilter, currentRegionLabel);
                  }
                }}
                placeholder="如：心理, 心理健康, 咨询服务（多个词用逗号或空格分隔，留空查最新全部）"
                className="bm-input"
              />
            </div>

            <button
              type="button"
              onClick={() => setShowAdvCrawl((prev) => !prev)}
              className="bm-btn bm-btn-secondary"
              style={{
                whiteSpace: isMobile ? 'normal' : 'nowrap',
                width: isMobile ? '100%' : undefined,
                justifyContent: isMobile ? 'center' : undefined,
              }}
            >
              {showAdvCrawl ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              <span>{showAdvCrawl ? '收起高级筛选与查找设置' : '展开高级筛选与查找设置'}</span>
              {(crawlMustContain.trim() || crawlExclude.trim() || crawlKeepUnmatched) && !showAdvCrawl && (
                <span className="bm-badge bm-badge-primary" style={{ height: '18px', fontSize: '11px', padding: '0 6px' }}>
                  已设条件
                </span>
              )}
            </button>
          </div>

          <div
            className="bm-section-meta"
            style={{
              marginBottom: showAdvCrawl ? '12px' : '0',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flexWrap: 'wrap',
              lineHeight: 1.5,
            }}
          >
            <Info size={13} color="var(--color-primary)" style={{ flexShrink: 0 }} />
            <span>
              填写关键词后，支持站内搜索的官网将按词精准查找，默认仅保留标题或正文命中任一关键词的标讯；留空则获取所选时间范围内的最新公告。
            </span>
          </div>

          {showAdvCrawl && (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '12px',
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: isMobile
                    ? 'minmax(0, 1fr)'
                    : 'repeat(auto-fit, minmax(min(100%, 186px), 1fr))',
                  gap: '12px',
                }}
              >
                <div>
                  <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                    必须同时包含（可选）
                  </label>
                  <input
                    type="text"
                    value={crawlMustContain}
                    onChange={(e) => setCrawlMustContain(e.target.value)}
                    placeholder="逗号分隔，公告须同时包含全部词"
                    className="bm-input"
                  />
                </div>

                <div>
                  <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                    排除以下关键词（可选）
                  </label>
                  <input
                    type="text"
                    value={crawlExclude}
                    onChange={(e) => setCrawlExclude(e.target.value)}
                    placeholder="如：流标, 废标, 更正"
                    className="bm-input"
                  />
                </div>

                <div>
                  <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                    查找深度
                  </label>
                  <select
                    value={crawlMaxPages}
                    onChange={(e) => setCrawlMaxPages(Number(e.target.value))}
                    className="bm-select"
                  >
                    {DEPTH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                    访问节奏
                  </label>
                  <select
                    value={crawlPace}
                    onChange={(e) => setCrawlPace(e.target.value)}
                    className="bm-select"
                  >
                    {PACE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* 宽松保留开关（默认关闭，保持严格关键词过滤） */}
              <div
                style={{
                  paddingTop: '10px',
                  borderTop: '1px solid var(--color-border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '8px',
                }}
              >
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '13px',
                    fontWeight: 500,
                    color: 'var(--color-text)',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={crawlKeepUnmatched}
                    onChange={(e) => setCrawlKeepUnmatched(e.target.checked)}
                  />
                  <span>同时保留未命中关键词的同批次公告（仅将命中项置顶）</span>
                </label>
                <span className="bm-section-meta">
                  默认关闭：自动剔除无关公告，确保入库结果精准命中关键词
                </span>
              </div>
            </div>
          )}
        </div>

        {/* 跨站并发采集实时进度卡片 */}
        {crawlProgress && (() => {
          const pct = Math.min(
            100,
            Math.round(
              (crawlProgress.completedSources / Math.max(1, crawlProgress.totalSources)) * 100,
            ),
          );
          return (
            <div className="bm-card bm-card-pad" style={{ position: 'relative', overflow: 'hidden' }}>
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  bottom: 0,
                  width: '3px',
                  background: 'var(--color-primary)',
                }}
              />
              <div className="bm-card-header" style={{ marginBottom: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
                  <Loader2
                    size={16}
                    color="var(--color-primary)"
                    style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }}
                  />
                  <span className="bm-section-title">
                    正在查找最新标讯：{crawlProgress.targetLabel}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span
                    className="bm-badge bm-badge-primary"
                    style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                  >
                    已完成 {crawlProgress.completedSources} / {crawlProgress.totalSources} 个站点
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCancelCrawlWait()}
                    disabled={Boolean(cancellingTaskMap['crawl'])}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <X size={12} />
                    <span>{cancellingTaskMap['crawl'] ? '停止中...' : '停止查找'}</span>
                  </button>
                </div>
              </div>

              {/* 进度条 */}
              <div
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                style={{
                  width: '100%',
                  height: '7px',
                  borderRadius: 'var(--radius-pill)',
                  background: 'var(--color-surface-muted)',
                  overflow: 'hidden',
                  marginBottom: '12px',
                }}
              >
                <div
                  style={{
                    width: `${Math.max(pct, crawlProgress.completedSources > 0 ? pct : 6)}%`,
                    height: '100%',
                    borderRadius: 'var(--radius-pill)',
                    background: 'var(--color-primary)',
                    transition: 'width 240ms ease',
                  }}
                />
              </div>

              {/* 各站点实时完成状态胶囊 */}
              {crawlProgress.items.length > 0 ? (
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '6px',
                    maxHeight: '220px',
                    overflowY: 'auto',
                    paddingTop: '2px',
                  }}
                >
                  {crawlProgress.items.map((it) => {
                    const badgeClass =
                      it.status === 'ok'
                        ? 'bm-badge bm-badge-success'
                        : it.status === 'blocked'
                          ? 'bm-badge bm-badge-warning'
                          : it.status === 'error'
                            ? 'bm-badge bm-badge-danger'
                            : it.status === 'manual'
                              ? 'bm-badge bm-badge-neutral'
                              : 'bm-badge bm-badge-primary';
                    return (
                      <span
                        key={it.source_id}
                        className={badgeClass}
                        title={it.message || it.site}
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {it.status === 'running' && (
                          <Loader2 size={10} style={{ animation: 'spin 1s linear infinite' }} />
                        )}
                        <span>{formatCrawlCapsuleLabel(it)}</span>
                      </span>
                    );
                  })}
                </div>
              ) : (
                <div className="bm-section-meta">正在连接招采站点拉取公告，首个站点响应后将实时展示进度...</div>
              )}
            </div>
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
                badgeClass: 'bm-badge bm-badge-warning',
                icon: <ShieldAlert size={13} style={{ flexShrink: 0 }} />,
              },
              manual: {
                label: '需官网浏览',
                badgeClass: 'bm-badge bm-badge-info',
                icon: <Compass size={13} style={{ flexShrink: 0 }} />,
              },
              error: {
                label: '暂不可达',
                badgeClass: 'bm-badge bm-badge-danger',
                icon: <AlertTriangle size={13} style={{ flexShrink: 0 }} />,
              },
            };

            return (
              <details
                style={{
                  marginTop: '12px',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-sm)',
                  background: 'var(--color-surface-subtle)',
                  overflow: 'hidden',
                }}
              >
                <summary
                  style={{
                    cursor: 'pointer',
                    padding: '9px 12px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                    fontSize: '12.5px',
                    color: 'var(--color-text-body)',
                    listStyle: 'none',
                    userSelect: 'none',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 500 }}>
                    <ShieldAlert size={14} color="var(--color-warning)" style={{ flexShrink: 0 }} />
                    <span>
                      已自动跳过 {skippedSiteNotices.length} 个需官网验证、需官网浏览或暂不可达站点
                      <span style={{ color: 'var(--color-text-secondary)', fontWeight: 400 }}>
                        （点击展开一键直达官网搜索 / 粘贴导入）
                      </span>
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    {blockedSites.length > 0 && (
                      <span className="bm-badge bm-badge-warning">需官网验证 {blockedSites.length}</span>
                    )}
                    {manualPortals.length > 0 && (
                      <span className="bm-badge bm-badge-info">需官网浏览 {manualPortals.length}</span>
                    )}
                    {errorSites.length > 0 && (
                      <span className="bm-badge bm-badge-danger">暂不可达 {errorSites.length}</span>
                    )}
                    <ChevronDown size={14} style={{ color: 'var(--color-text-secondary)' }} />
                  </div>
                </summary>

                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '8px 10px 10px',
                    borderTop: '1px solid var(--color-border)',
                    background: 'var(--color-surface)',
                  }}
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
                        key={`${kind}-${entry.source_id || idx}`}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                          padding: '7px 10px',
                          borderRadius: 'var(--radius-sm)',
                          background: 'var(--color-surface-subtle)',
                          border: '1px solid var(--color-border)',
                          color: 'var(--color-text-body)',
                          fontSize: '12.5px',
                        }}
                      >
                        <div
                          style={{
                            flex: 1,
                            minWidth: '220px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '7px',
                            flexWrap: 'wrap',
                            lineHeight: 1.5,
                          }}
                        >
                          <span className={meta.badgeClass} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            {meta.icon}
                            <span>{meta.label}</span>
                          </span>
                          <strong style={{ color: 'var(--color-text)' }}>
                            {entry.site || entry.source_id || '目标站点'}
                          </strong>
                          {friendlyMsg && (
                            <span style={{ color: 'var(--color-text-secondary)', fontSize: '12px' }}>
                              {friendlyMsg}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: '6px', flexShrink: 0, flexWrap: 'wrap' }}>
                          {targetUrl && (
                            <button
                              type="button"
                              onClick={() => openExternalUrl(targetUrl)}
                              className={kwSearchUrl ? 'bm-btn bm-btn-primary bm-btn-sm' : 'bm-btn bm-btn-secondary bm-btn-sm'}
                              title={
                                kwSearchUrl
                                  ? `带关键词「${crawlReport.usedKeywords}」直达官网搜索结果页`
                                  : '打开招采官网查看'
                              }
                            >
                              <span>{kwSearchUrl ? '带词直达官网' : '打开官网'}</span>
                              <ExternalLink size={11} />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openPasteImportModal(entry.source_id)}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                          >
                            <ClipboardPaste size={11} />
                            <span>粘贴公告导入</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </details>
            );
          };

          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div
                className="bm-card bm-card-pad"
                style={{ position: 'relative', overflow: 'hidden' }}
              >
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    bottom: 0,
                    width: '3px',
                    background: 'var(--color-primary)',
                  }}
                />

                <div className="bm-card-header" style={{ marginBottom: '14px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
                    <CheckCircle2 size={17} color="var(--color-primary)" />
                    <span className="bm-section-title">查找结果：{crawlReport.targetLabel}</span>
                    {crawlReport.data.crawled_at && (
                      <span className="bm-section-meta" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {new Date(crawlReport.data.crawled_at).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() =>
                        handleJumpToNoticesWithCrawlFilter(
                          crawlReport.usedKeywords,
                          crawlReport.usedRegion,
                        )
                      }
                      className="bm-btn bm-btn-soft bm-btn-sm"
                    >
                      <span>
                        {primaryCrawlKw || crawlReport.usedRegion
                          ? '去标讯搜索库查看（带入本次筛选）'
                          : '去标讯搜索库查看全部'}
                      </span>
                      <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCrawlReport(null);
                        patchNewsSnapshot({ crawlReport: null });
                      }}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      title="关闭结果"
                    >
                      <X size={15} />
                    </button>
                  </div>
                </div>

                {/* 4 张纯白人因 KPI 指标卡 */}
                <div className="bm-kpi-grid">
                  <div className="bm-kpi-card bm-kpi-accent-neutral">
                    <span className="bm-kpi-label">本次扫描条数</span>
                    <div className="bm-kpi-value">{crawlReport.data.total_crawled ?? 0}</div>
                  </div>
                  <div className="bm-kpi-card bm-kpi-accent-primary">
                    <span className="bm-kpi-label">
                      {crawlReport.usedKeywords ? '关键词命中条数' : '有效可用条数'}
                    </span>
                    <div className="bm-kpi-value" style={{ color: 'var(--color-primary)' }}>
                      {crawlReport.usedKeywords ? kwMatchedCount : (crawlReport.data.after_filter ?? reportResults.length)}
                    </div>
                  </div>
                  <div className="bm-kpi-card bm-kpi-accent-success">
                    <span className="bm-kpi-label">新增入库条数</span>
                    <div
                      className="bm-kpi-value"
                      style={{ color: savedCount > 0 ? 'var(--color-success)' : 'var(--color-text)' }}
                    >
                      {savedCount}
                    </div>
                  </div>
                  <div className="bm-kpi-card bm-kpi-accent-neutral">
                    <span className="bm-kpi-label">库内已有跳过</span>
                    <div className="bm-kpi-value" style={{ color: 'var(--color-text-secondary)' }}>
                      {duplicatesSkipped}
                    </div>
                  </div>
                </div>

                {isAllDedupFallback && (
                  <div
                    className="bm-callout bm-callout-success"
                    style={{
                      marginTop: '12px',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '10px',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
                      <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                      <span>
                        本次扫描的 {duplicatesSkipped} 条标讯均已在库中，点击前往标讯搜索库查看
                        {primaryCrawlKw
                          ? `（自动带入本次关键词「${primaryCrawlKw}」）`
                          : crawlReport.usedRegion
                            ? `（自动带入本次地区「${crawlReport.usedRegion}」）`
                            : ''}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        handleJumpToNoticesWithCrawlFilter(
                          crawlReport.usedKeywords,
                          crawlReport.usedRegion,
                        )
                      }
                      className="bm-btn bm-btn-primary bm-btn-sm"
                    >
                      <span>前往标讯搜索库查看</span>
                      <ArrowRight size={13} />
                    </button>
                  </div>
                )}

                {showNoKeywordHitInfo && (
                  <div className="bm-callout bm-callout-info" style={{ marginTop: '12px' }}>
                    <span>
                      未命中「{crawlReport.usedKeywords}」；因当前开启了“同时保留未命中公告”，已保留同批次 {reportResults.length} 条最新公告。
                    </span>
                  </div>
                )}

                {Boolean(crawlReport.usedKeywords) && kwMatchedCount === 0 && reportResults.length === 0 && !isAllDedupFallback && (
                  <div className="bm-callout bm-callout-info" style={{ marginTop: '12px', alignItems: 'center' }}>
                    <Info size={15} style={{ flexShrink: 0 }} />
                    <span>
                      本次扫描 {crawlReport.data.total_crawled ?? 0} 条公告，未发现包含「{crawlReport.usedKeywords}」的标讯（已自动剔除无关公告）。可适当放宽「发布时间范围」、精简关键词，或切换地区查看。
                    </span>
                  </div>
                )}

                {renderCollapsedSiteNotices()}
              </div>

              {/* 结果下方直接预览本次新查到的标讯 */}
              {displayResults.length > 0 && (
                <div className="bm-card bm-card-pad">
                  <div
                    className="bm-card-header"
                    style={{
                      paddingBottom: '12px',
                      borderBottom: '1px solid var(--color-border)',
                    }}
                  >
                    <h4 className="bm-section-title" style={{ flex: '1 1 240px', minWidth: 0 }}>
                      本次新查到的标讯（展示前 {previewResults.length} 条 / 共 {reportResults.length} 条）
                    </h4>
                    <button
                      type="button"
                      onClick={handleJumpToNoticesResetAll}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      <span>去标讯搜索库查看全部</span>
                      <ArrowRight size={13} />
                    </button>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {displayResults.map((item, idx) => {
                      const isHit = item.extra_meta?.keyword_hit === true;
                      const isConverting = Boolean(item.id && convertingId === item.id);
                      return (
                        <div
                          key={item.id || `${item.url}-${idx}`}
                          className="bm-card"
                          style={{
                            padding: '13px 16px',
                            boxShadow: 'none',
                            borderLeft: isHit ? '3px solid var(--color-success)' : undefined,
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'flex-start',
                            gap: '14px',
                            flexWrap: 'wrap',
                          }}
                        >
                          <div style={{ flex: '1 1 300px', minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' }}>
                              {renderNoticeTypeBadge(item.notice_type)}
                              {isHit && (
                                <span className="bm-badge bm-badge-success">命中关键词</span>
                              )}
                              {item.area && (
                                <span className="bm-badge bm-badge-neutral">{item.area}</span>
                              )}
                              {item.budget && (
                                <span
                                  className="bm-badge bm-badge-warning"
                                  style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                                >
                                  {item.budget_label ? `${item.budget_label}：` : '预算：'}
                                  {item.budget}
                                </span>
                              )}
                              {item.pub_date && (
                                <span className="bm-section-meta" style={{ fontVariantNumeric: 'tabular-nums' }}>
                                  {item.pub_date}
                                </span>
                              )}
                            </div>

                            <button
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                              style={{
                                background: 'none',
                                border: 'none',
                                padding: 0,
                                textAlign: 'left',
                                cursor: 'pointer',
                                fontSize: '14px',
                                fontWeight: 600,
                                color: 'var(--color-text)',
                                lineHeight: 1.45,
                              }}
                            >
                              {item.title}
                            </button>

                            <div
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-secondary)',
                                marginTop: '5px',
                                display: 'flex',
                                gap: '12px',
                                flexWrap: 'wrap',
                              }}
                            >
                              {item.source && <span>来源：{item.source}</span>}
                              {item.purchaser && <span>采购人：{item.purchaser}</span>}
                              {item.tender_end_time && (
                                <span style={{ color: 'var(--color-danger)', fontVariantNumeric: 'tabular-nums' }}>
                                  截止：{item.tender_end_time}
                                </span>
                              )}
                            </div>
                          </div>

                          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => void openNoticeDrawer(item)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              <Eye size={12} />
                              <span>详情</span>
                            </button>
                            {item.id && canCreateProject && (
                              <button
                                type="button"
                                onClick={() => void handleConvertToProject(item, true)}
                                disabled={Boolean(convertingId)}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                              >
                                {isConverting ? (
                                  <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                                ) : (
                                  <FolderPlus size={12} />
                                )}
                                <span>{isConverting ? '立项中...' : '一键立项'}</span>
                              </button>
                            )}
                            {isPublicExternalUrl(item.url) && (
                              <button
                                type="button"
                                onClick={() => openExternalUrl(item.url)}
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                              >
                                <span>查看官网原文</span>
                                <ExternalLink size={11} />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* 已接入招采站点状态汇总条 + 按地区分组明细 */}
        {catalogLoading && !catalog ? (
          <div className="bm-card bm-empty" style={{ padding: '48px 20px' }}>
            <Loader2 size={24} color="var(--color-primary)" style={{ animation: 'spin 1s linear infinite', marginBottom: '10px' }} />
            <div style={{ fontSize: '13px' }}>正在加载官方招采站点目录...</div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div
              className="bm-card bm-card-pad-sm"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div className="bm-head">
                <div className="bm-head-row">
                  <div className="bm-head-title">
                    <Globe size={15} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                    <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                      已接入招采站点状态
                    </span>
                  </div>
                  <div className="bm-head-actions">
                    <button
                      type="button"
                      onClick={() => setShowSiteStatusGrid((prev) => !prev)}
                      aria-expanded={showSiteStatusGrid}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      {showSiteStatusGrid ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                      <span>
                        {showSiteStatusGrid ? '收起各站点明细' : `展开查看各站点明细 (${sources.length} 站)`}
                      </span>
                    </button>
                  </div>
                </div>
                <div className="bm-head-meta">
                  <span className="bm-badge bm-badge-success">
                    可用 {Math.max(0, sources.length - openBreakerCount)} / {sources.length} 站
                  </span>
                  <span className="bm-badge bm-badge-primary">
                    <MapPin size={11} /> 覆盖 {regionList.length} 个地区
                  </span>
                  <span className="bm-badge bm-badge-neutral">
                    支持站内搜索 {searchableSourceCount} 站
                  </span>
                  {openBreakerCount > 0 && (
                    <span className="bm-badge bm-badge-danger">
                      暂时受限 {openBreakerCount} 站
                    </span>
                  )}
                </div>
              </div>

              {showSiteStatusGrid && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                    paddingTop: '10px',
                    borderTop: '1px solid var(--color-border)',
                  }}
                >
                  <div
                    className="bm-search-box"
                    style={{
                      flex: isMobile ? '1 1 100%' : '1 1 240px',
                      maxWidth: isMobile ? '100%' : '360px',
                    }}
                  >
                    <span className="bm-search-icon">
                      <Search size={13} />
                    </span>
                    <input
                      type="text"
                      value={siteSearchKeyword}
                      onChange={(e) => setSiteSearchKeyword(e.target.value)}
                      placeholder="快速筛选站点名称、地区或行业（如：北京、心理、广东）..."
                      className="bm-input bm-input-sm"
                      style={{ paddingRight: siteSearchKeyword ? '28px' : '10px' }}
                    />
                    {siteSearchKeyword && (
                      <button
                        type="button"
                        aria-label="清空站点筛选"
                        onClick={() => setSiteSearchKeyword('')}
                        style={{
                          position: 'absolute',
                          right: '6px',
                          background: 'transparent',
                          border: 'none',
                          color: 'var(--color-text-muted)',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          padding: '2px',
                        }}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>

                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '12.5px',
                      color: siteOnlySearchable ? 'var(--color-primary-hover)' : 'var(--color-text-body)',
                      fontWeight: siteOnlySearchable ? 600 : 400,
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={siteOnlySearchable}
                      onChange={(e) => setSiteOnlySearchable(e.target.checked)}
                    />
                    <span>仅看支持站内搜索 ({searchableSourceCount})</span>
                  </label>

                  <span className="bm-section-meta" style={{ marginLeft: 'auto' }}>
                    当前显示 {filteredSiteTotal} / {sources.length} 站
                    {crawlerRegionFilter !== 'all' ? `（地区：${crawlerRegionFilter}）` : ''}
                  </span>
                </div>
              )}
            </div>

            {showSiteStatusGrid && visibleRegions.length === 0 && (
              <div className="bm-card bm-empty" style={{ padding: '32px 20px' }}>
                <div style={{ fontSize: '13.5px', color: 'var(--color-text-secondary)' }}>
                  当前筛选条件下暂无匹配站点，请清除搜索词或切换「地区范围」。
                </div>
              </div>
            )}

            {showSiteStatusGrid &&
              visibleRegions.map((reg) => {
                const regSources = reg.filteredSources;
                const searchableInReg = regSources.filter((s) => s.supports_keyword_search).length;
                return (
                  <div key={reg.region} className="bm-card bm-card-pad">
                    <div className="bm-card-header" style={{ marginBottom: '14px' }}>
                      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <h4 className="bm-section-title">
                            <MapPin size={15} color="var(--color-primary)" />
                            <span>{reg.region}</span>
                          </h4>
                          <span className="bm-badge bm-badge-neutral">{regSources.length} 个站点</span>
                          {searchableInReg > 0 && (
                            <span className="bm-badge bm-badge-primary">
                              支持站内搜索 {searchableInReg} 站
                            </span>
                          )}
                        </div>
                        <div className="bm-section-meta" style={{ marginTop: '3px' }}>
                          {reg.region === '全国'
                            ? '国家级政府采购、公共资源交易、综合招采网及央企采购平台'
                            : `${reg.region}地区政府采购网、公共资源交易平台及本地重点采购单位`}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleDirectCrawlRegion(reg.region, `${reg.region}（${reg.source_count} 站）`)
                        }
                        disabled={isBusy}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        {crawlingTarget === `region:${reg.region}` ? (
                          <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                        ) : (
                          <Play size={13} />
                        )}
                        <span>采集{reg.region}全部站点</span>
                      </button>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))',
                        gap: '12px',
                      }}
                    >
                      {regSources.map((src) => {
                        const breakerOpen = Boolean(src.breaker?.circuit_open);
                        const isCrawlingThis = crawlingTarget === src.id;
                        return (
                          <div
                            key={src.id}
                            className="bm-card"
                            style={{
                              padding: '14px 15px',
                              boxShadow: 'none',
                              borderColor: breakerOpen ? 'var(--color-danger-border)' : 'var(--color-border)',
                              display: 'flex',
                              flexDirection: 'column',
                              justifyContent: 'space-between',
                              gap: '10px',
                            }}
                          >
                            <div>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                                <div style={{ fontWeight: 600, fontSize: '13.5px', color: 'var(--color-text)', lineHeight: 1.4 }}>
                                  {src.name}
                                </div>
                                <span
                                  className={`bm-badge ${breakerOpen ? 'bm-badge-danger' : 'bm-badge-success'}`}
                                  style={{ flexShrink: 0 }}
                                >
                                  {breakerOpen ? '访问受限' : '正常'}
                                </span>
                              </div>

                              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                                <span
                                  className={`bm-badge ${(src.region || '全国') !== '全国' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                                  style={{ fontWeight: 600 }}
                                >
                                  <MapPin size={10} /> {src.region || '全国'}
                                </span>
                                <span className="bm-badge bm-badge-neutral">{src.industry}</span>
                                {src.supports_keyword_search && (
                                  <span className="bm-badge bm-badge-success">支持站内搜索</span>
                                )}
                              </div>

                              <div
                                style={{
                                  marginTop: '8px',
                                  fontSize: '12px',
                                  color: 'var(--color-text-secondary)',
                                  lineHeight: 1.5,
                                }}
                              >
                                栏目：{src.channels.slice(0, 4).map((c) => c.name).join(' / ')}
                                {src.channels.length > 4 ? ` 等 ${src.channels.length} 项` : ''}
                              </div>

                              {breakerOpen && (
                                <div
                                  className="bm-callout bm-callout-danger"
                                  style={{ marginTop: '10px', padding: '8px 10px', flexDirection: 'column', gap: '6px', fontSize: '12px' }}
                                >
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', width: '100%', flexWrap: 'wrap' }}>
                                    <span style={{ fontWeight: 600, flex: '1 1 160px', minWidth: 0 }}>
                                      该站点暂时访问受限（预计 {formatOpenUntil(src.breaker?.open_until)} 自动恢复）
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => void handleResetBreaker(src.id)}
                                      disabled={resettingBreakerId === src.id}
                                      className="bm-btn bm-btn-danger bm-btn-sm"
                                      style={{ height: '24px', padding: '0 8px' }}
                                    >
                                      {resettingBreakerId === src.id ? '连接中...' : '重新连接'}
                                    </button>
                                  </div>
                                  <div style={{ opacity: 0.9 }}>
                                    建议稍后重试，或点击下方「打开官网」直接浏览最新公告。
                                  </div>
                                </div>
                              )}
                            </div>

                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '8px',
                                flexWrap: 'wrap',
                                paddingTop: '10px',
                                borderTop: '1px solid var(--color-surface-muted)',
                              }}
                            >
                              <button
                                type="button"
                                onClick={() => openExternalUrl(src.home_url || src.origin)}
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                              >
                                <span>打开官网</span>
                                <ExternalLink size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDirectCrawlSource(src)}
                                disabled={isBusy}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                              >
                                {isCrawlingThis ? (
                                  <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                                ) : (
                                  <Play size={12} />
                                )}
                                <span>{isCrawlingThis ? '查找中...' : '立即查找此站'}</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </div>
    );
  };

  // ========== Tab 3: 今日热点/商机 ==========
  const renderTodayHotTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 列表容器与操作栏（统一使用顶部分段筛选 + 计数，避免与大指标卡重复） */}
      <div className="bm-card bm-card-pad">
        <div
          className="bm-toolbar"
          style={{
            marginBottom: '14px',
            paddingBottom: '12px',
            borderBottom: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', maxWidth: '100%' }}>
            <div
              className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
              role="tablist"
              aria-label="今日热点分类筛选"
              style={isMobile ? { maxWidth: '100%' } : undefined}
            >
              {(
                [
                  { key: 'all' as HotCategory, label: '全部', count: hotStats.total, icon: <Newspaper size={13} /> },
                  { key: 'hot' as HotCategory, label: '热点', count: hotStats.hot_count, icon: <Flame size={13} /> },
                  { key: 'business' as HotCategory, label: '商机', count: hotStats.business_count, icon: <Briefcase size={13} /> },
                ] as const
              ).map((cat) => (
                <button
                  key={cat.key}
                  type="button"
                  role="tab"
                  aria-selected={hotCategory === cat.key}
                  onClick={() => setHotCategory(cat.key)}
                  className={`bm-segmented-item${hotCategory === cat.key ? ' is-active' : ''}`}
                >
                  {cat.icon}
                  <span>{cat.label}</span>
                  <span className="bm-tab-count">{cat.count}</span>
                </button>
              ))}
            </div>
            <span className="bm-section-meta">
              {hotStats.date || getTodayIso()} 今日新入库 {hotStats.total} 条
            </span>
          </div>

          <button
            type="button"
            onClick={() => void handleRefreshHot()}
            disabled={hotRefreshing}
            className="bm-btn bm-btn-primary bm-btn-sm"
          >
            {hotRefreshing ? (
              <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Zap size={13} />
            )}
            <span>
              {hotRefreshing
                ? `刷新中${hotRefreshProgress ? ` ${Math.max(5, Math.min(99, Math.round(hotRefreshProgress.progress * 100)))}%` : '...'}`
                : '立即刷新'}
            </span>
          </button>
        </div>

        <div
          className="bm-section-meta"
          style={{
            marginBottom: '12px',
            padding: '8px 12px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--color-surface-subtle)',
            border: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            lineHeight: 1.5,
          }}
        >
          <Info size={13} color="var(--color-primary)" style={{ flexShrink: 0 }} />
          <span>
            数据来自<strong>今日新入库</strong>标讯自动提炼：<strong>「热点」</strong>按预算规模与关注度排序，<strong>「商机」</strong>来自命中监控关键词或 AI 语义高匹配的重点可投项目。
          </span>
        </div>

        {/* 今日热点异步刷新实时进度条 */}
        {hotRefreshing && hotRefreshProgress && (
          <div
            style={{
              marginBottom: '14px',
              padding: '10px 14px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--color-primary-border, rgba(37, 99, 235, 0.22))',
              background: 'var(--color-primary-light, rgba(37, 99, 235, 0.06))',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
                marginBottom: '7px',
              }}
            >
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '7px',
                  flex: '1 1 240px',
                  minWidth: 0,
                  fontSize: '12.5px',
                  fontWeight: 600,
                  color: 'var(--color-primary-hover)',
                }}
              >
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
                <span>{hotRefreshProgress.message}</span>
              </div>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '10px',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                }}
              >
                <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                  {Math.max(5, Math.min(99, Math.round(hotRefreshProgress.progress * 100)))}%
                  {hotRefreshProgress.elapsedSeconds > 0
                    ? ` · 已耗时 ${hotRefreshProgress.elapsedSeconds}s`
                    : ''}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCancelHotRefresh()}
                  disabled={Boolean(cancellingTaskMap['hot_refresh'])}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                  style={{ height: '24px', padding: '0 10px' }}
                >
                  {cancellingTaskMap['hot_refresh'] ? '取消中...' : '取消'}
                </button>
              </div>
            </div>
            <div
              style={{
                width: '100%',
                height: '6px',
                borderRadius: '999px',
                background: 'var(--color-border)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.max(5, Math.min(99, Math.round(hotRefreshProgress.progress * 100)))}%`,
                  height: '100%',
                  background: 'var(--color-primary)',
                  transition: 'width 260ms ease',
                }}
              />
            </div>
          </div>
        )}

        {hotLoading ? (
          <div className="bm-empty" style={{ padding: '44px 20px' }}>
            <Loader2 size={24} color="var(--color-primary)" style={{ animation: 'spin 1s linear infinite', marginBottom: '10px' }} />
            <div style={{ fontSize: '13px' }}>正在加载今日热点与商机...</div>
          </div>
        ) : hotItems.length === 0 ? (
          <div className="bm-empty" style={{ padding: '52px 20px' }}>
            <TrendingUp size={36} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              {hotCategory === 'all'
                ? '今日暂无热点与商机数据'
                : `今日暂无「${hotCategory === 'hot' ? '热点' : '商机'}」分类数据`}
            </div>
            <div style={{ fontSize: '13px', maxWidth: '520px', marginBottom: '18px', color: 'var(--color-text-secondary)' }}>
              点击下方「立即刷新今日热点」从监控任务同步最新招标信息，或前往「源头直采」按地区与关键词实时查找。
            </div>
            <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <button
                type="button"
                onClick={() => void handleRefreshHot()}
                disabled={hotRefreshing}
                className="bm-btn bm-btn-primary"
              >
                {hotRefreshing ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Zap size={14} />
                )}
                <span>{hotRefreshing ? '刷新中...' : '立即刷新今日热点'}</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('crawler')}
                className="bm-btn bm-btn-secondary"
              >
                <Globe size={14} />
                <span>前往源头直采</span>
              </button>
              {hotCategory !== 'all' && (
                <button
                  type="button"
                  onClick={() => setHotCategory('all')}
                  className="bm-btn bm-btn-ghost"
                >
                  <span>查看全部今日标讯</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {hotItems.map((item, idx) => {
              const isConverting = convertingId === item.id;
              const snippet = item.brief_text || item.content || '';
              const accentColor = item.is_hot
                ? 'var(--color-danger)'
                : item.category === 'business'
                  ? 'var(--color-primary)'
                  : 'var(--color-border-strong)';
              return (
                <div
                  key={item.id || idx}
                  className="bm-card"
                  style={{
                    position: 'relative',
                    overflow: 'hidden',
                    padding: '15px 18px',
                    boxShadow: 'none',
                  }}
                >
                  <div
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: '3px',
                      background: accentColor,
                    }}
                  />

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', flexWrap: 'wrap' }}>
                    <div style={{ flex: isMobile ? '1 1 100%' : '1 1 420px', minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '7px' }}>
                        <span
                          style={{
                            fontSize: '12px',
                            color: 'var(--color-text-muted)',
                            fontWeight: 600,
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          #{idx + 1}
                        </span>
                        {getCategoryBadge(item.category)}
                        {item.notice_type && renderNoticeTypeBadge(item.notice_type)}
                        {item.area && (
                          <span
                            className={`bm-badge ${item.area !== '全国' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                            style={{ fontWeight: 600 }}
                          >
                            <MapPin size={11} /> {item.area}
                          </span>
                        )}
                        {item.industry && (
                          <span className="bm-badge bm-badge-neutral">{item.industry}</span>
                        )}
                      </div>

                      <div style={{ marginBottom: '7px' }}>
                        <button
                          type="button"
                          onClick={() => void openNoticeDrawer(item)}
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: 0,
                            textAlign: 'left',
                            cursor: 'pointer',
                            fontSize: '14.5px',
                            fontWeight: 600,
                            color: 'var(--color-text)',
                            lineHeight: 1.48,
                          }}
                        >
                          {item.title}
                        </button>
                      </div>

                      {(item.budget || item.purchaser || item.tender_end_time) && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', fontSize: '12.5px', marginBottom: '7px' }}>
                          {item.budget && (
                            <span
                              className="bm-badge bm-badge-warning"
                              style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                            >
                              预算：{item.budget}
                            </span>
                          )}
                          {item.purchaser && (
                            <span style={{ color: 'var(--color-text-body)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <Building2 size={12} color="var(--color-text-muted)" />
                              {item.purchaser}
                            </span>
                          )}
                          {item.tender_end_time && (
                            <span
                              style={{
                                color: 'var(--color-danger)',
                                fontWeight: 500,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              <Clock size={12} /> 截止：{item.tender_end_time}
                            </span>
                          )}
                        </div>
                      )}

                      {snippet && (
                        <div
                          style={{
                            fontSize: '12.5px',
                            color: 'var(--color-text-secondary)',
                            lineHeight: 1.6,
                            display: '-webkit-box',
                            WebkitLineClamp: 2,
                            WebkitBoxOrient: 'vertical',
                            overflow: 'hidden',
                          }}
                        >
                          {snippet.substring(0, 180)}
                          {snippet.length > 180 ? '...' : ''}
                        </div>
                      )}

                      <div
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-muted)',
                          marginTop: '8px',
                          display: 'flex',
                          gap: '12px',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {item.pub_date && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Clock size={11} /> {item.pub_date}
                          </span>
                        )}
                        {item.source && (
                          <span>来源：{item.source.length > 26 ? `${item.source.substring(0, 26)}...` : item.source}</span>
                        )}
                        {item.keyword_score > 0 && (
                          <span
                            style={{ color: 'var(--color-success)' }}
                            title="根据监控关键词命中频次与标题权重综合评估，数值越高匹配越强"
                          >
                            关键词匹配：{getKeywordMatchLabel(item.keyword_score)}（参考 {item.keyword_score.toFixed(1)}）
                          </span>
                        )}
                        {item.relevance_score > 0 && (
                          <span style={{ color: 'var(--color-text-secondary)' }}>
                            AI 匹配度：{(item.relevance_score * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>

                    <div
                      style={{
                        flexShrink: 0,
                        display: 'flex',
                        flexDirection: isMobile ? 'row' : 'column',
                        flexWrap: isMobile ? 'wrap' : undefined,
                        justifyContent: isMobile ? 'space-between' : undefined,
                        alignItems: isMobile ? 'center' : 'flex-end',
                        gap: '10px',
                        width: isMobile ? '100%' : undefined,
                        paddingTop: isMobile ? '8px' : undefined,
                        borderTop: isMobile ? '1px solid var(--color-surface-muted)' : undefined,
                      }}
                    >
                      {(() => {
                        const hotMeta = getHotLevelMeta(item.hot_score || 0);
                        return (
                          <div
                            style={{
                              textAlign: isMobile ? 'left' : 'right',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: isMobile ? 'flex-start' : 'flex-end',
                              gap: '3px',
                            }}
                            title="综合关键词命中与 AI 匹配度计算（≥ 0.5 标记为热点，越高越值得优先关注）"
                          >
                            <span className={`bm-badge ${hotMeta.badgeClass}`} style={{ fontWeight: 600 }}>
                              {hotMeta.label}
                            </span>
                            <div
                              style={{
                                fontSize: '11.5px',
                                color: 'var(--color-text-muted)',
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              关注指数 {(item.hot_score || 0).toFixed(1)}
                            </div>
                          </div>
                        );
                      })()}

                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => void openNoticeDrawer(item)}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <Eye size={12} />
                          <span>详情</span>
                        </button>
                        {canCreateProject && (
                          <button
                            type="button"
                            onClick={() => void handleConvertToProject(item, true)}
                            disabled={Boolean(convertingId)}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                          >
                            {isConverting ? (
                              <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                            ) : (
                              <FolderPlus size={12} />
                            )}
                            <span>{isConverting ? '立项中...' : '一键立项'}</span>
                          </button>
                        )}
                        {isPublicExternalUrl(item.url) && (
                          <button
                            type="button"
                            onClick={() => openExternalUrl(item.url)}
                            title="查看官网原文"
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                          >
                            <ExternalLink size={12} />
                            <span>查看官网原文</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 企业画像配置（默认收起为单行摘要条，按需展开编辑，与标讯库 AI 智能挑标共享配置） */}
      <div className={showProfileCard ? 'bm-card bm-card-pad' : 'bm-card bm-card-pad-sm'}>
        {showProfileCard ? (
          <>
            <div className="bm-card-header" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '10px' }}>
              <h3 className="bm-section-title">
                <Sparkles size={15} color="var(--color-primary)" />
                <span>企业画像（用于 AI 挑标筛选）</span>
              </h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <label
                  style={{
                    fontSize: '12.5px',
                    color: 'var(--color-text-secondary)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                  }}
                >
                  <span>匹配阈值</span>
                  <select
                    value={aiMatchThreshold}
                    onChange={(e) => setAiMatchThreshold(Number(e.target.value))}
                    className="bm-select bm-select-sm"
                    style={{ width: 'auto' }}
                  >
                    {buildThresholdOptions(aiMatchThreshold).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  onClick={() => setShowProfileCard(false)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <ChevronUp size={13} />
                  <span>收起</span>
                </button>
              </div>
            </div>
            <textarea
              rows={2}
              value={companyProfile}
              onChange={(e) => setCompanyProfile(e.target.value)}
              placeholder="填写主营业务、核心资质、优势区域及预算偏好"
              className="bm-textarea"
              style={{ minHeight: '64px' }}
            />
          </>
        ) : (
          <div className="bm-toolbar" style={{ gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0, flex: 1 }}>
              <Sparkles size={14} color="var(--color-primary)" style={{ flexShrink: 0 }} />
              <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', whiteSpace: 'nowrap' }}>
                AI 挑标画像：
              </span>
              <span
                style={{
                  fontSize: '12.5px',
                  color: companyProfile.trim() ? 'var(--color-text-body)' : 'var(--color-text-muted)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                }}
                title={companyProfile.trim() || undefined}
              >
                {profilePreview}
              </span>
              <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                匹配阈值 {Math.round(aiMatchThreshold * 100)}%
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowProfileCard(true)}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ flexShrink: 0 }}
            >
              <Edit3 size={12} />
              <span>编辑画像与阈值</span>
            </button>
          </div>
        )}
      </div>

      {/* 任务执行 / AI 过滤结果预览区（置于任务列表上方，执行完立即可见无需翻页到底部） */}
      {taskPreviewTitle && (
        <div className="bm-card bm-card-pad" style={{ border: '1.5px solid var(--color-primary-border)' }}>
          <div
            className="bm-card-header"
            style={{
              paddingBottom: '12px',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            <h4 className="bm-section-title" style={{ flex: '1 1 240px', minWidth: 0 }}>{taskPreviewTitle}</h4>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              {taskPreviewTaskId && (
                <button
                  type="button"
                  onClick={() => handleJumpTaskToNotices(taskPreviewTaskId)}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  <span>在标讯搜索库中查看</span>
                  <ArrowRight size={12} />
                </button>
              )}
              <button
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
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                title="关闭预览"
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {taskPreviewItems.length === 0 ? (
            <div className="bm-empty" style={{ padding: '28px 16px' }}>
              <div style={{ fontSize: '13px' }}>暂无匹配记录</div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {taskPreviewItems.map((item, idx) => {
                const reason =
                  typeof item.extra_meta?.relevance_reason === 'string'
                    ? item.extra_meta.relevance_reason
                    : '';
                return (
                  <div
                    key={item.id || idx}
                    className="bm-card"
                    style={{
                      padding: '13px 16px',
                      boxShadow: 'none',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: '14px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ flex: isMobile ? '1 1 100%' : '1 1 340px', minWidth: 0 }}>
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '6px' }}>
                        {renderNoticeTypeBadge(item.notice_type)}
                        {item.area && (
                          <span className="bm-badge bm-badge-neutral">{item.area}</span>
                        )}
                        {item.budget && (
                          <span
                            className="bm-badge bm-badge-warning"
                            style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                          >
                            {item.budget}
                          </span>
                        )}
                        {item.relevance_score > 0 && (
                          <span className="bm-badge bm-badge-success" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            AI 相关度 {(item.relevance_score * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void openNoticeDrawer(item)}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          textAlign: 'left',
                          cursor: 'pointer',
                          fontSize: '14px',
                          fontWeight: 600,
                          color: 'var(--color-text)',
                          lineHeight: 1.45,
                        }}
                      >
                        {item.title}
                      </button>
                      <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        {item.pub_date && <span>{item.pub_date}</span>}
                        {item.source && <span>来源：{item.source}</span>}
                        {item.purchaser && <span>采购人：{item.purchaser}</span>}
                      </div>
                      {reason && (
                        <div
                          style={{
                            fontSize: '12.5px',
                            color: 'var(--color-text-body)',
                            marginTop: '6px',
                            background: 'var(--color-surface-subtle)',
                            border: '1px solid var(--color-border)',
                            padding: '6px 10px',
                            borderRadius: 'var(--radius-sm)',
                            lineHeight: 1.5,
                          }}
                        >
                          AI 评估理由：{reason}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexShrink: 0, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => void openNoticeDrawer(item)}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        详情
                      </button>
                      {item.id && canCreateProject && (
                        <button
                          type="button"
                          onClick={() => void handleConvertToProject(item, true)}
                          disabled={Boolean(convertingId)}
                          className="bm-btn bm-btn-soft bm-btn-sm"
                        >
                          {convertingId === item.id ? '立项中...' : '一键立项'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 监控任务列表与新建面板 */}
      <div className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
            <h3 className="bm-section-title">
              <Bell size={16} color="var(--color-primary)" />
              <span>定时监控任务</span>
            </h3>
            {schedulerStatus && (
              <span
                className={`bm-badge ${schedulerStatus.running ? 'bm-badge-success' : 'bm-badge-neutral'}`}
                title={
                  schedulerStatus.last_tick_at
                    ? `最近巡检：${new Date(schedulerStatus.last_tick_at).toLocaleString()}`
                    : '定时巡检状态'
                }
              >
                <span
                  style={{
                    width: '6px',
                    height: '6px',
                    borderRadius: '50%',
                    background: schedulerStatus.running ? 'var(--color-success)' : 'var(--color-text-muted)',
                  }}
                />
                <span>
                  {schedulerStatus.running
                    ? `自动巡检运行中（${schedulerStatus.active_tasks_count} 个活跃）`
                    : '自动巡检未启动'}
                </span>
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button
              type="button"
              onClick={() => {
                void loadTasks();
                void loadSchedulerStatus();
              }}
              className="bm-btn bm-btn-secondary bm-btn-sm bm-btn-icon"
              title="刷新任务列表与巡检状态"
            >
              <RefreshCw size={14} />
            </button>
            <button
              type="button"
              onClick={() => setShowAddTask((prev) => !prev)}
              className={`bm-btn bm-btn-sm ${showAddTask ? 'bm-btn-secondary' : 'bm-btn-primary'}`}
            >
              <Plus size={14} />
              <span>{showAddTask ? '收起表单' : '新建监控任务'}</span>
            </button>
          </div>
        </div>

        <div
          className="bm-section-meta"
          style={{
            marginBottom: '14px',
            padding: '8px 12px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--color-surface-subtle)',
            border: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            lineHeight: 1.5,
          }}
        >
          <Info size={13} color="var(--color-primary)" style={{ flexShrink: 0 }} />
          <span>
            监控任务由团队共享维护：所有成员均可新建、编辑与启停任务（<strong>启停或修改配置将对团队全体成员生效</strong>）；仅管理员可删除任务。
          </span>
        </div>

        {showAddTask && (
          <div
            style={{
              marginBottom: '18px',
              padding: '18px',
              border: '1px solid var(--color-primary-border)',
              background: 'var(--color-surface-subtle)',
              borderRadius: '10px',
            }}
          >
            {/* 基础必填项与频次 */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile
                  ? 'minmax(0, 1fr)'
                  : 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
                gap: '12px',
                marginBottom: '12px',
              }}
            >
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  任务名称 *
                </label>
                <input
                  type="text"
                  value={newTaskName}
                  onChange={(e) => setNewTaskName(e.target.value)}
                  placeholder="如：电网与算力中心项目监控"
                  className="bm-input"
                />
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  包含以下任一关键词（逗号分隔）*
                </label>
                <input
                  type="text"
                  value={newTaskKeywords}
                  onChange={(e) => setNewTaskKeywords(e.target.value)}
                  placeholder="智慧城市, 算力, 变电站"
                  className="bm-input"
                />
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  发布时间范围
                </label>
                <select
                  value={newTaskLookback}
                  onChange={(e) => setNewTaskLookback(Number(e.target.value))}
                  className="bm-select"
                >
                  {spanOptions.map((sp) => (
                    <option key={sp.code} value={sp.hours}>
                      {sp.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  检测频率
                </label>
                <select
                  value={newTaskInterval}
                  onChange={(e) => setNewTaskInterval(Number(e.target.value))}
                  className="bm-select"
                >
                  {buildIntervalOptions(newTaskInterval).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 点选地区范围 */}
            <div style={{ marginBottom: '12px' }}>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '6px' }}>
                关注地区范围（可多选，不选则覆盖全网核心检索源）
              </label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {regionList.map((reg) => {
                  const selected = newTaskRegions.includes(reg.region);
                  return (
                    <button
                      type="button"
                      key={reg.region}
                      onClick={() => toggleNewTaskRegion(reg.region)}
                      className={`bm-btn bm-btn-sm ${selected ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                    >
                      {selected ? <Check size={12} /> : <Plus size={12} />}
                      <span>
                        {reg.region} ({reg.source_count})
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 高级筛选、指定站点与推送设置（默认折叠） */}
            <details
              style={{
                marginBottom: '16px',
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
              }}
            >
              <summary
                style={{
                  cursor: 'pointer',
                  userSelect: 'none',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                <span>高级筛选、指定站点与推送设置（可选）</span>
                {taskAdvancedCount > 0 && (
                  <span className="bm-badge bm-badge-primary" style={{ height: '19px', fontSize: '11px' }}>
                    已配置 {taskAdvancedCount} 项
                  </span>
                )}
              </summary>

              <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile
                      ? 'minmax(0, 1fr)'
                      : 'repeat(auto-fit, minmax(min(100%, 190px), 1fr))',
                    gap: '12px',
                  }}
                >
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      必须同时包含（可选）
                    </label>
                    <input
                      type="text"
                      value={newTaskMustContain}
                      onChange={(e) => setNewTaskMustContain(e.target.value)}
                      placeholder="如：招标, 系统"
                      className="bm-input"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      排除以下关键词（可选）
                    </label>
                    <input
                      type="text"
                      value={newTaskExclude}
                      onChange={(e) => setNewTaskExclude(e.target.value)}
                      placeholder="如：流标, 废标, 已结束"
                      className="bm-input"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      查找深度
                    </label>
                    <select
                      value={newTaskMaxPages}
                      onChange={(e) => setNewTaskMaxPages(Number(e.target.value))}
                      className="bm-select"
                    >
                      {DEPTH_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* 勾选内置采集站点 */}
                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      marginBottom: '6px',
                    }}
                  >
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: 0 }}>
                      指定内置采集站点（已选 {newTaskSources.length} / {catalog?.sources.length || 0}）
                    </label>
                    <select
                      aria-label="按地区筛选可选站点"
                      value={newTaskSiteRegionFilter}
                      onChange={(e) => setNewTaskSiteRegionFilter(e.target.value)}
                      className="bm-select bm-select-sm"
                      style={{ width: isMobile ? '100%' : 'auto', maxWidth: '100%' }}
                    >
                      <option value="all">全部地区站点</option>
                      {regionList.map((reg) => (
                        <option key={reg.region} value={reg.region}>
                          {reg.region}（{reg.source_count} 站）
                        </option>
                      ))}
                    </select>
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile
                        ? 'minmax(0, 1fr)'
                        : 'repeat(auto-fill, minmax(min(100%, 225px), 1fr))',
                      gap: '6px',
                      maxHeight: '220px',
                      overflowY: 'auto',
                      padding: '10px',
                      background: 'var(--color-surface-subtle)',
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                    }}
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
                          <label
                            key={src.id}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              fontSize: '12.5px',
                              cursor: 'pointer',
                              color: 'var(--color-text-body)',
                              padding: '3px 4px',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleNewTaskSource(src.id)}
                            />
                            <span
                              style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                              title={`[${src.region || '全国'}] ${src.name} (${src.industry})`}
                            >
                              [{src.region || '全国'}] {src.name}
                            </span>
                          </label>
                        );
                      })}
                  </div>
                </div>

                {/* 附加自定义网址与群机器人 Webhook */}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile
                      ? 'minmax(0, 1fr)'
                      : 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                    gap: '12px',
                  }}
                >
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      自定义监控网址（可选）
                    </label>
                    <input
                      type="text"
                      value={newTaskCustomSites}
                      onChange={(e) => setNewTaskCustomSites(e.target.value)}
                      placeholder="https://example.gov.cn/zbgg, https://..."
                      className="bm-input"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      群机器人推送地址（飞书 / 企微 / 钉钉，可选）
                    </label>
                    <input
                      type="url"
                      value={newTaskWebhook}
                      onChange={(e) => setNewTaskWebhook(e.target.value)}
                      placeholder="选填：https://open.feishu.cn/open-apis/bot/v2/hook/..."
                      className="bm-input"
                    />
                  </div>
                </div>
              </div>
            </details>

            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => setShowAddTask(false)}
                className="bm-btn bm-btn-secondary"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleAddTask()}
                disabled={creatingTask}
                className="bm-btn bm-btn-primary"
              >
                {creatingTask && <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />}
                <span>{creatingTask ? '创建中...' : '确认创建'}</span>
              </button>
            </div>
          </div>
        )}

        {tasks.length === 0 ? (
          <div className="bm-empty" style={{ padding: '44px 20px' }}>
            <Bell size={34} color="var(--color-border-strong)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              暂无定时监控任务
            </div>
            <div style={{ fontSize: '13px', maxWidth: '480px', marginBottom: '18px', color: 'var(--color-text-secondary)' }}>
              设置关注的地区与核心关键词后，系统将定时自动更新商机并入库，不错过重要招标公告。
            </div>
            <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
              <button
                type="button"
                onClick={() => setShowAddTask(true)}
                className="bm-btn bm-btn-primary"
              >
                <Plus size={14} />
                <span>新建第一个监控任务</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('crawler')}
                className="bm-btn bm-btn-secondary"
              >
                <Globe size={14} />
                <span>先去源头直采试搜</span>
              </button>
            </div>
          </div>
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
              <div
                style={{
                  display: 'inline-flex',
                  gap: '6px',
                  alignItems: 'center',
                  justifyContent: isCompact ? 'flex-start' : 'flex-end',
                  flexWrap: 'wrap',
                }}
              >
                <button
                  type="button"
                  onClick={() => void handleRunTask(task)}
                  disabled={isRowBusy || isDeleting}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  {isRunningCrawl ? (
                    <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Play size={12} />
                  )}
                  <span>
                    {isRunningCrawl
                      ? `更新中 ${rowPct}%`
                      : runningTaskId === task.id && !rowProgress
                        ? taskActionLabel || '运行中'
                        : '立即更新'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleSemanticFilter(task)}
                  disabled={isRowBusy || isDeleting}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  {isRunningFilter ? (
                    <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Sparkles size={12} />
                  )}
                  <span>{isRunningFilter ? `AI挑标 ${rowPct}%` : 'AI挑标'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleViewTaskResults(task)}
                  disabled={isViewing || isDeleting}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  {isViewing && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                  <span>{isViewing ? '加载中' : '结果'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => openEditTaskModal(task)}
                  disabled={isRowBusy || isDeleting}
                  title="编辑监控任务配置（对团队生效）"
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Edit3 size={12} />
                  <span>编辑</span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleToggleTask(task)}
                  disabled={isToggling || isDeleting}
                  title={
                    task.enabled
                      ? '暂停后将停止团队共享任务的自动巡检'
                      : '启用后将按频率为团队自动巡检更新'
                  }
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                >
                  {isToggling && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                  <span>{isToggling ? '切换中' : task.enabled ? '暂停' : '启用'}</span>
                </button>

                {canManageNews && (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteTask(task);
                      setDeleteTaskError('');
                    }}
                    disabled={isRowBusy || isDeleting}
                    title="删除监控任务（需二次确认）"
                    className="bm-btn bm-btn-danger bm-btn-sm bm-btn-icon"
                  >
                    {isDeleting ? (
                      <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Trash2 size={13} />
                    )}
                  </button>
                )}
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
              <div
                style={{
                  padding: '10px 14px',
                  borderRadius: isCompact ? 'var(--radius-md)' : undefined,
                  background: 'var(--color-primary-light, rgba(37, 99, 235, 0.05))',
                  borderLeft: '3px solid var(--color-primary)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    flexWrap: 'wrap',
                    marginBottom: '7px',
                  }}
                >
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '7px',
                      fontSize: '12.5px',
                      fontWeight: 600,
                      color: 'var(--color-primary-hover)',
                      flex: '1 1 240px',
                      minWidth: 0,
                    }}
                  >
                    <span
                      className="bm-badge bm-badge-primary"
                      style={{ fontSize: '11px', height: '20px', flexShrink: 0 }}
                    >
                      {rowProgress.taskType === 'news_semantic_filter'
                        ? 'AI 挑标'
                        : '立即更新'}
                    </span>
                    <Loader2
                      size={13}
                      style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }}
                    />
                    <span style={{ wordBreak: 'break-word' }}>{rowProgress.message}</span>
                  </div>
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '10px',
                      fontSize: '12px',
                      color: 'var(--color-text-secondary)',
                      flexShrink: 0,
                    }}
                  >
                    <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                      {rowPct}%
                      {rowProgress.elapsedSeconds > 0
                        ? ` · 已耗时 ${rowProgress.elapsedSeconds}s`
                        : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCancelMonitorTask(task.id)}
                      disabled={isCancelling}
                      className="bm-btn bm-btn-soft bm-btn-sm"
                      style={{ height: '24px', padding: '0 10px' }}
                    >
                      {isCancelling ? '取消中...' : '取消'}
                    </button>
                  </div>
                </div>
                <div
                  style={{
                    width: '100%',
                    height: '6px',
                    borderRadius: '999px',
                    background: 'var(--color-border)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${rowPct}%`,
                      height: '100%',
                      background: 'var(--color-primary)',
                      transition: 'width 260ms ease',
                    }}
                  />
                </div>
              </div>
            );
          };

          if (isCompact) {
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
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
                    <div
                      key={task.id}
                      className="bm-card bm-card-pad-sm"
                      style={{
                        boxShadow: 'none',
                        opacity: task.enabled || isRowBusy ? 1 : 0.7,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap' }}>
                        <div style={{ fontWeight: 600, color: 'var(--color-text)', fontSize: '14px' }}>
                          {task.name}
                        </div>
                        <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' }}>
                          <span className={`bm-badge ${task.enabled ? 'bm-badge-success' : 'bm-badge-neutral'}`}>
                            {task.enabled ? '自动监控中' : '已暂停'}
                          </span>
                          {task.webhook_url && (
                            <span className="bm-badge bm-badge-primary" title={task.webhook_url}>
                              <Send size={10} /> 已配群推送
                            </span>
                          )}
                        </div>
                      </div>

                      <div style={{ fontSize: '12.5px', color: 'var(--color-text-body)', lineHeight: 1.6 }}>
                        <div>包含任一：{task.keywords || '（全部）'}</div>
                        {task.must_contain_keywords && (
                          <div style={{ color: 'var(--color-success)' }}>
                            必须同时含：{task.must_contain_keywords}
                          </div>
                        )}
                        {task.exclude_keywords && (
                          <div style={{ color: 'var(--color-danger)' }}>
                            排除：{task.exclude_keywords}
                          </div>
                        )}
                      </div>

                      <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.6, fontVariantNumeric: 'tabular-nums' }}>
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
                        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                          {task.creator_name && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <User size={11} /> 创建人：{task.creator_name}
                            </span>
                          )}
                          {task.last_run_at && (
                            <span>上次运行：{new Date(task.last_run_at).toLocaleString()}</span>
                          )}
                        </div>
                      </div>

                      <div style={{ paddingTop: '8px', borderTop: '1px solid var(--color-surface-muted)' }}>
                        {renderTaskActions(task, rowProgress, isRunningCrawl, isRunningFilter, isRowBusy, rowPct)}
                      </div>

                      {rowProgress && renderTaskProgressBox(task, rowProgress, rowPct)}
                    </div>
                  );
                })}
              </div>
            );
          }

          return (
            <div className="bm-table-wrap" style={{ overflowX: 'auto' }}>
              <table className="bm-table">
                <thead>
                  <tr>
                    <th style={{ minWidth: '170px' }}>任务名称与状态</th>
                    <th style={{ minWidth: '200px' }}>筛选条件</th>
                    <th style={{ minWidth: '200px' }}>查找范围与频率</th>
                    <th style={{ textAlign: 'right', minWidth: '340px' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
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
                        <tr style={{ opacity: task.enabled || isRowBusy ? 1 : 0.65 }}>
                          <td>
                            <div style={{ fontWeight: 600, color: 'var(--color-text)', fontSize: '13.5px', marginBottom: '4px' }}>
                              {task.name}
                            </div>
                            <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' }}>
                              <span className={`bm-badge ${task.enabled ? 'bm-badge-success' : 'bm-badge-neutral'}`}>
                                {task.enabled ? '自动监控中' : '已暂停'}
                              </span>
                              {task.webhook_url && (
                                <span className="bm-badge bm-badge-primary" title={task.webhook_url}>
                                  <Send size={10} /> 已配群推送
                                </span>
                              )}
                            </div>
                            {task.creator_name && (
                              <div
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  marginTop: '5px',
                                  fontSize: '11.5px',
                                  color: 'var(--color-text-muted)',
                                }}
                              >
                                <User size={11} />
                                <span>创建人：{task.creator_name}</span>
                              </div>
                            )}
                          </td>

                          <td>
                            <div style={{ fontSize: '12.5px', color: 'var(--color-text-body)', lineHeight: 1.55 }}>
                              <div>包含任一：{task.keywords || '（全部）'}</div>
                              {task.must_contain_keywords && (
                                <div style={{ color: 'var(--color-success)' }}>
                                  必须同时含：{task.must_contain_keywords}
                                </div>
                              )}
                              {task.exclude_keywords && (
                                <div style={{ color: 'var(--color-danger)' }}>
                                  排除：{task.exclude_keywords}
                                </div>
                              )}
                            </div>
                          </td>

                          <td>
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.55, fontVariantNumeric: 'tabular-nums' }}>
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
                                <div style={{ color: 'var(--color-text-muted)' }}>
                                  上次运行：{new Date(task.last_run_at).toLocaleString()}
                                </div>
                              )}
                            </div>
                          </td>

                          <td style={{ textAlign: 'right' }}>
                            {renderTaskActions(task, rowProgress, isRunningCrawl, isRunningFilter, isRowBusy, rowPct)}
                          </td>
                        </tr>
                        {rowProgress && (
                          <tr>
                            <td colSpan={4} style={{ padding: 0 }}>
                              {renderTaskProgressBox(task, rowProgress, rowPct)}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        })()}
      </div>
    </div>
    );
  };

  // ========== 右侧滑出式「标讯结构化提取详情」抽屉 ==========
  const renderDetailDrawer = () => {
    if (!drawerOpen || !drawerNotice) return null;

    const extraMeta = drawerNotice.extra_meta || {};
    const annexNames = Array.isArray(extraMeta.annex_names)
      ? (extraMeta.annex_names as unknown[]).map((x) => String(x)).filter(Boolean)
      : [];
    const budgetRaw = typeof extraMeta.budget_raw === 'string' ? extraMeta.budget_raw : '';
    const budgetWan = typeof extraMeta.budget_wan === 'number' ? extraMeta.budget_wan : null;
    const drawerAiReason = getRelevanceReason(drawerNotice);
    const isConverting = Boolean(drawerNotice.id && convertingId === drawerNotice.id);

    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1000,
          display: 'flex',
          justifyContent: 'flex-end',
          background: 'rgba(15, 23, 42, 0.44)',
          backdropFilter: 'blur(2px)',
        }}
        onClick={closeDetailDrawer}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            width: isMobile ? '100vw' : 'min(800px, 94vw)',
            maxWidth: '100vw',
            height: '100dvh',
            background: 'var(--color-surface)',
            boxShadow: '-12px 0 36px rgba(15, 23, 42, 0.16)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* 抽屉固定头部 */}
          <div
            style={{
              padding: isMobile ? '14px 16px 12px' : '18px 24px 16px',
              borderBottom: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                {renderNoticeTypeBadge(drawerNotice.notice_type)}
                {drawerNotice.area && (
                  <span
                    className={`bm-badge ${drawerNotice.area !== '全国' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                    style={{ fontWeight: 600 }}
                  >
                    <MapPin size={11} /> {drawerNotice.area}
                  </span>
                )}
                {drawerNotice.industry && (
                  <span className="bm-badge bm-badge-neutral">{drawerNotice.industry}</span>
                )}
                {drawerNotice.relevance_score > 0 && (
                  <span
                    className={`bm-badge ${drawerNotice.relevance_score >= 0.6 ? 'bm-badge-success' : 'bm-badge-primary'}`}
                    style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                  >
                    <Sparkles size={11} /> AI 匹配 {(drawerNotice.relevance_score * 100).toFixed(0)}%
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={closeDetailDrawer}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                title="关闭抽屉"
              >
                <X size={16} />
              </button>
            </div>

            <h3
              style={{
                fontSize: isMobile ? '15.5px' : '17px',
                fontWeight: 700,
                color: 'var(--color-text)',
                lineHeight: 1.45,
                marginTop: '10px',
                marginBottom: 0,
                wordBreak: 'break-word',
              }}
            >
              {drawerNotice.title}
            </h3>
          </div>

          {/* 抽屉内联报错条（独立渲染于抽屉内部，不被全屏遮罩遮挡） */}
          {drawerError && (
            <div
              style={{
                padding: isMobile ? '10px 16px 0' : '12px 24px 0',
                flexShrink: 0,
              }}
            >
              <div
                className="bm-callout bm-callout-danger"
                style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>{drawerError}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setDrawerError('')}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '24px', height: '24px', color: 'inherit' }}
                  aria-label="关闭抽屉错误提示"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}

          {/* 抽屉滚动内容区 */}
          <div
            style={{
              flex: 1,
              overflowY: 'auto',
              WebkitOverflowScrolling: 'touch',
              padding: isMobile ? '16px' : '20px 24px',
              display: 'flex',
              flexDirection: 'column',
              gap: isMobile ? '16px' : '20px',
            }}
          >
            {drawerLoading && (
              <div className="bm-callout bm-callout-info" style={{ alignItems: 'center' }}>
                <Loader2 size={15} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
                <span>正在加载完整公告正文与核心信息...</span>
              </div>
            )}

            {(drawerNotice.relevance_score > 0 || drawerAiReason) && (
              <div className="bm-callout bm-callout-success" style={{ alignItems: 'flex-start' }}>
                <Sparkles size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                <div>
                  <div style={{ fontWeight: 600, marginBottom: drawerAiReason ? '2px' : 0 }}>
                    AI 商机匹配度：
                    {drawerNotice.relevance_score > 0
                      ? `${(drawerNotice.relevance_score * 100).toFixed(0)}%`
                      : '已评估'}
                  </div>
                  {drawerAiReason && <div>AI 推荐理由：{drawerAiReason}</div>}
                </div>
              </div>
            )}

            {/* 内联字段修正模式 */}
            {isEditingNotice && (
              <div
                className="bm-card bm-card-pad-sm"
                style={{
                  background: 'var(--color-surface-subtle)',
                  borderColor: 'var(--color-primary-border)',
                }}
              >
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '12px' }}>
                  手动补充/修正信息
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr', gap: '10px' }}>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      公告类型
                    </label>
                    <select
                      value={editForm.notice_type || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, notice_type: e.target.value }))}
                      className="bm-select bm-select-sm"
                    >
                      {(catalog?.notice_types || ['招标公告', '采购公告', '中标公告', '更正公告', '流标公告']).map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      省份地区
                    </label>
                    <select
                      value={editForm.area || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, area: e.target.value }))}
                      className="bm-select bm-select-sm"
                    >
                      {(catalog?.provinces || ['全国']).map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      预算 / 控制价
                    </label>
                    <input
                      type="text"
                      value={editForm.budget || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, budget: e.target.value }))}
                      placeholder="如：580万元"
                      className="bm-input bm-input-sm"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      投标 / 响应截止时间
                    </label>
                    <input
                      type="text"
                      value={editForm.tender_end_time || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, tender_end_time: e.target.value }))}
                      placeholder="如：2026-12-10 09:30"
                      className="bm-input bm-input-sm"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      采购人
                    </label>
                    <input
                      type="text"
                      value={editForm.purchaser || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, purchaser: e.target.value }))}
                      className="bm-input bm-input-sm"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      代理机构
                    </label>
                    <input
                      type="text"
                      value={editForm.agency || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, agency: e.target.value }))}
                      className="bm-input bm-input-sm"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      项目编号
                    </label>
                    <input
                      type="text"
                      value={editForm.project_code || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, project_code: e.target.value }))}
                      className="bm-input bm-input-sm"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '4px' }}>
                      采购方式
                    </label>
                    <input
                      type="text"
                      value={editForm.purchase_method || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, purchase_method: e.target.value }))}
                      placeholder="公开招标 / 竞争性磋商"
                      className="bm-input bm-input-sm"
                    />
                  </div>
                </div>
                <div style={{ marginTop: '12px', display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    onClick={() => setIsEditingNotice(false)}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveNoticeEdit()}
                    disabled={savingNoticeEdit}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    {savingNoticeEdit ? (
                      <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Check size={12} />
                    )}
                    <span>保存修正</span>
                  </button>
                </div>
              </div>
            )}

            {/* 分区 1：基础溯源信息 */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <Globe size={15} color="var(--color-primary)" />
                <span>基础溯源信息</span>
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                  gap: '10px 18px',
                  padding: isMobile ? '12px 14px' : '14px 16px',
                  background: 'var(--color-surface-subtle)',
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  fontSize: '13px',
                }}
              >
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>来源平台：</span>
                  <strong style={{ color: 'var(--color-text)' }}>{drawerNotice.source || '—'}</strong>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>所属地区：</span>
                  <strong style={{ color: 'var(--color-text)' }}>{drawerNotice.area || '全国'}</strong>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>所属行业：</span>
                  <span style={{ color: 'var(--color-text)' }}>{drawerNotice.industry || '—'}</span>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>发布日期：</span>
                  <span style={{ color: 'var(--color-text)', fontVariantNumeric: 'tabular-nums' }}>
                    {drawerNotice.pub_date || '—'}
                  </span>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>项目编号：</span>
                  <span style={{ color: 'var(--color-text)', fontFamily: 'var(--font-mono)', fontSize: '12.5px' }}>
                    {drawerNotice.project_code || '—'}
                  </span>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>原文链接：</span>
                  {isPublicExternalUrl(drawerNotice.url) ? (
                    <button
                      type="button"
                      onClick={() => openExternalUrl(drawerNotice.url)}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        cursor: 'pointer',
                        color: 'var(--color-primary)',
                        fontSize: '13px',
                        fontWeight: 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      <span>查看官网原文</span>
                      <ExternalLink size={12} />
                    </button>
                  ) : (
                    <span style={{ color: 'var(--color-text-muted)' }}>网页粘贴导入（无官网原文链接）</span>
                  )}
                </div>
              </div>
            </section>

            {/* 分区 2：商务核心要素（6 级漏斗提取） */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <Briefcase size={15} color="var(--color-warning)" />
                <span>商务核心要素</span>
              </div>
              <div
                className="bm-card bm-card-pad-sm"
                style={{ boxShadow: 'none', display: 'flex', flexDirection: 'column', gap: '14px' }}
              >
                {/* 预算/控制价纯白人因指标条 */}
                <div
                  className={`bm-kpi-card ${drawerNotice.budget ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '10px',
                    boxShadow: 'none',
                  }}
                >
                  <div>
                    <div className="bm-kpi-label">
                      预算 / 控制价
                      {drawerNotice.budget_label ? `（${drawerNotice.budget_label}）` : ''}
                    </div>
                    <div
                      className="bm-kpi-value"
                      style={{
                        color: drawerNotice.budget ? 'var(--color-warning-hover)' : 'var(--color-text-muted)',
                        marginTop: '4px',
                      }}
                    >
                      {drawerNotice.budget || '未披露'}
                    </div>
                    {budgetRaw && budgetRaw !== drawerNotice.budget && (
                      <div className="bm-kpi-meta" style={{ marginTop: '3px' }}>
                        原文片段：{budgetRaw}
                      </div>
                    )}
                  </div>
                  {budgetWan !== null && (
                    <span className="bm-badge bm-badge-warning" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      折合 {budgetWan} 万元
                    </span>
                  )}
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                    gap: '12px 18px',
                    fontSize: '13px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>采购人</div>
                    <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>{drawerNotice.purchaser || '—'}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>代理机构</div>
                    <div style={{ fontWeight: 500, color: 'var(--color-text-body)' }}>{drawerNotice.agency || '—'}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>采购方式</div>
                    <div style={{ fontWeight: 500, color: 'var(--color-text-body)' }}>{drawerNotice.purchase_method || '—'}</div>
                  </div>
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>投标 / 响应截止时间</div>
                    <div
                      style={{
                        fontWeight: 600,
                        color: drawerNotice.tender_end_time ? 'var(--color-danger)' : 'var(--color-text)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {drawerNotice.tender_end_time || '—'}
                    </div>
                  </div>
                  {(drawerNotice.winning_bidder || drawerNotice.winning_amount) && (
                    <>
                      <div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>中标 / 成交人</div>
                        <div style={{ fontWeight: 600, color: 'var(--color-success-hover)' }}>
                          {drawerNotice.winning_bidder || '—'}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '3px' }}>中标 / 成交金额</div>
                        <div style={{ fontWeight: 700, color: 'var(--color-success-hover)', fontVariantNumeric: 'tabular-nums' }}>
                          {drawerNotice.winning_amount || '—'}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </section>

            {/* 分区 3：防错配联系人列表 */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <Phone size={15} color="var(--color-success)" />
                <span>联系人列表</span>
              </div>
              {drawerNotice.contacts && drawerNotice.contacts.length > 0 ? (
                <div className="bm-table-wrap">
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th>角色</th>
                        <th>姓名</th>
                        <th>联系电话</th>
                      </tr>
                    </thead>
                    <tbody>
                      {drawerNotice.contacts.map((c, idx) => (
                        <tr key={idx}>
                          <td style={{ color: 'var(--color-text-secondary)' }}>{c.role || '联系人'}</td>
                          <td style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                              <User size={13} color="var(--color-text-muted)" /> {c.name || '—'}
                            </span>
                          </td>
                          <td style={{ fontFamily: 'var(--font-mono)', color: 'var(--color-success-hover)', fontWeight: 600 }}>
                            {c.phone || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--color-surface-subtle)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border)',
                    fontSize: '13px',
                    color: 'var(--color-text-secondary)',
                  }}
                >
                  暂未从正文中提取到明确配对的联系人信息
                </div>
              )}
            </section>

            {/* 分区 4：公开附件清单 */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <Paperclip size={15} color="var(--color-primary)" />
                <span>公开附件清单</span>
              </div>
              {drawerNotice.file_urls.length > 0 || annexNames.length > 0 ? (
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--color-surface-subtle)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  {drawerNotice.file_urls.map((fileUrl, idx) => (
                    <button
                      key={`url-${idx}`}
                      type="button"
                      onClick={() => openExternalUrl(fileUrl)}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{
                        width: '100%',
                        justifyContent: 'space-between',
                        height: '34px',
                        padding: '0 12px',
                        color: 'var(--color-primary)',
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <Download size={13} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {extractFilenameFromUrl(fileUrl)}
                        </span>
                      </span>
                      <ExternalLink size={12} style={{ flexShrink: 0 }} />
                    </button>
                  ))}
                  {annexNames.length > 0 && (
                    <div style={{ marginTop: drawerNotice.file_urls.length > 0 ? '4px' : 0 }}>
                      <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '6px' }}>
                        正文提及附件文件名：
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {annexNames.map((name, idx) => (
                          <span key={`name-${idx}`} className="bm-badge bm-badge-primary" title={name}>
                            <span className="bm-badge-text">{name}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--color-surface-subtle)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border)',
                    fontSize: '13px',
                    color: 'var(--color-text-secondary)',
                  }}
                >
                  未检测到公开下载附件链接
                </div>
              )}
            </section>

            {/* 分区 5：公告正文（14px / 1.72 舒适阅读行高） */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <FileText size={15} color="var(--color-text-secondary)" />
                <span>公告正文</span>
              </div>
              <div
                className="bm-card"
                style={{
                  padding: isMobile ? '14px' : '18px 20px',
                  boxShadow: 'none',
                  overflowWrap: 'anywhere',
                }}
              >
                {renderCleanedNoticeContent(drawerNotice.content || drawerNotice.brief_text || '')}
              </div>
            </section>
          </div>

          {/* 抽屉底部操作栏（唯一主按钮原则，移动端预留安全区内边距） */}
          <div
            style={{
              padding: isMobile
                ? '12px 16px calc(14px + env(safe-area-inset-bottom, 0px))'
                : '14px 24px calc(14px + env(safe-area-inset-bottom, 0px))',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: isMobile ? '10px' : '12px',
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: isMobile ? '10px' : '12px',
                flexWrap: 'wrap',
                width: isMobile ? '100%' : undefined,
                justifyContent: isMobile ? 'space-between' : undefined,
              }}
            >
              {canCreateProject && (
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '12.5px',
                    color: 'var(--color-text-secondary)',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={downloadAnnexOnConvert}
                    onChange={(e) => setDownloadAnnexOnConvert(e.target.checked)}
                  />
                  <span>立项时同步下载公开附件</span>
                </label>
              )}

              {drawerNotice.id && (
                <button
                  type="button"
                  onClick={() => (isEditingNotice ? setIsEditingNotice(false) : handleStartEditNotice())}
                  className={`bm-btn bm-btn-sm ${isEditingNotice ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                >
                  <Edit3 size={13} />
                  <span>{isEditingNotice ? '取消编辑' : '编辑整理字段'}</span>
                </button>
              )}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                width: isMobile ? '100%' : undefined,
              }}
            >
              {isConverting && convertProgress && (
                <button
                  type="button"
                  onClick={() => void handleCancelConvert()}
                  disabled={Boolean(cancellingTaskMap['convert'])}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  {cancellingTaskMap['convert'] ? '取消中...' : '取消立项'}
                </button>
              )}
              {canCreateProject ? (
                <button
                  type="button"
                  onClick={() => void handleConvertToProject(drawerNotice, downloadAnnexOnConvert)}
                  disabled={Boolean(convertingId) || !drawerNotice.id}
                  title="转为个人投标项目并进入招标解读"
                  className="bm-btn bm-btn-primary"
                  style={isMobile ? { flex: 1, justifyContent: 'center', minHeight: '40px' } : undefined}
                >
                  {isConverting ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <FolderPlus size={14} />
                  )}
                  <span>
                    {isConverting
                      ? `${convertProgress?.message || '立项中...'} (${Math.max(5, Math.min(99, Math.round((convertProgress?.progress ?? 0.1) * 100)))}%)`
                      : '一键立项'}
                  </span>
                </button>
              ) : (
                <span
                  className="bm-badge bm-badge-neutral"
                  title="当前账号暂无创建标书项目权限，请联系管理员开启"
                  style={{ height: '32px', padding: '0 12px', fontSize: '12.5px' }}
                >
                  当前账号无立项权限
                </span>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  // ========== 粘贴网页公告导入弹窗 ==========
  const renderManualModal = () => {
    if (!manualModalOpen) return null;
    const selectedSourceSpec = manualSourceId !== 'custom' ? sourceMap.get(manualSourceId) : undefined;
    const closeManualModal = () => {
      if (manualSubmitting) return;
      setManualModalOpen(false);
      setManualError('');
    };
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1100,
          background: 'rgba(15, 23, 42, 0.46)',
          backdropFilter: 'blur(2px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: isMobile ? '12px' : '16px',
        }}
        onClick={closeManualModal}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="bm-popover"
          style={{
            width: 'min(660px, calc(100vw - 24px))',
            maxWidth: 'calc(100vw - 24px)',
            maxHeight: '90dvh',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          {/* 弹窗固定头部 */}
          <div
            style={{
              padding: isMobile ? '14px 16px 12px' : '18px 22px 14px',
              borderBottom: '1px solid var(--color-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: '12px',
              flexShrink: 0,
            }}
          >
            <h3 className="bm-section-title" style={{ fontSize: '16px' }}>
              <ClipboardPaste size={17} color="var(--color-primary)" />
              <span>粘贴网页公告导入</span>
            </h3>
            <button
              type="button"
              onClick={closeManualModal}
              disabled={manualSubmitting}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              title="关闭"
            >
              <X size={16} />
            </button>
          </div>

          {/* 弹窗内联报错条（确保校验或导入失败直接可见，不被遮罩挡住） */}
          {manualError && (
            <div style={{ padding: isMobile ? '12px 16px 0' : '14px 22px 0', flexShrink: 0 }}>
              <div
                className="bm-callout bm-callout-danger"
                style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>{manualError}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setManualError('')}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '24px', height: '24px', color: 'inherit' }}
                  aria-label="关闭弹窗错误提示"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}

          {/* 弹窗滚动表单区 */}
          <div
            style={{
              flex: 1,
              overflowY: 'auto',
              padding: isMobile ? '14px 16px' : '18px 22px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div className="bm-section-meta" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Info size={13} color="var(--color-primary)" style={{ flexShrink: 0 }} />
              <span>公告标题与公告正文<strong>至少填写一项</strong>；若仅粘贴正文，系统将自动取正文首行作为标题。</span>
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12.5px' }}>
                公告标题（与正文至少填一项，留空取正文首行）
              </label>
              <input
                type="text"
                value={manualTitle}
                onChange={(e) => {
                  setManualTitle(e.target.value);
                  if (manualError) setManualError('');
                }}
                placeholder="例如：XX 省电力公司 2026 年数字化变电站改造公开招标公告"
                className="bm-input"
              />
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12.5px' }}>
                公告正文（与标题至少填一项）
              </label>
              <textarea
                rows={7}
                value={manualContent}
                onChange={(e) => {
                  setManualContent(e.target.value);
                  if (manualError) setManualError('');
                }}
                placeholder="粘贴公告全文，自动提取预算、截止时间、采购人与联系方式..."
                className="bm-textarea"
                style={{ minHeight: '150px' }}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr', gap: '12px' }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <label className="bm-label" style={{ fontSize: '12.5px', marginBottom: 0 }}>
                    来源平台
                  </label>
                  {selectedSourceSpec && (
                    <button
                      type="button"
                      onClick={() => openExternalUrl(selectedSourceSpec.home_url || selectedSourceSpec.origin)}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        cursor: 'pointer',
                        fontSize: '12px',
                        fontWeight: 500,
                        color: 'var(--color-primary)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                      }}
                    >
                      <span>打开该官网</span>
                      <ExternalLink size={11} />
                    </button>
                  )}
                </div>
                <select
                  value={manualSourceId}
                  onChange={(e) => setManualSourceId(e.target.value)}
                  className="bm-select"
                >
                  <option value="custom">网页粘贴导入（自定义来源）</option>
                  {(catalog?.sources || []).map((s) => (
                    <option key={s.id} value={s.id}>
                      [{s.region || '全国'}] {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12.5px' }}>
                  发布日期
                </label>
                <input
                  type="date"
                  value={manualPubDate}
                  onChange={(e) => setManualPubDate(e.target.value)}
                  className="bm-input"
                />
              </div>
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12.5px' }}>
                原文链接（选填）
              </label>
              <input
                type="url"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="https://..."
                className="bm-input"
              />
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: !isMobile && manualSourceId === 'custom' ? '1fr 1fr' : 'minmax(0, 1fr)',
                gap: '12px',
              }}
            >
              {manualSourceId === 'custom' && (
                <div>
                  <label className="bm-label" style={{ fontSize: '12.5px' }}>
                    自定义来源名称（选填）
                  </label>
                  <input
                    type="text"
                    value={manualCustomSource}
                    onChange={(e) => setManualCustomSource(e.target.value)}
                    placeholder="如：某某市公共资源交易中心"
                    className="bm-input"
                  />
                </div>
              )}
              <div>
                <label className="bm-label" style={{ fontSize: '12.5px' }}>
                  项目编号（选填）
                </label>
                <input
                  type="text"
                  value={manualProjectCode}
                  onChange={(e) => setManualProjectCode(e.target.value)}
                  placeholder="如：CG-2026-0018"
                  className="bm-input"
                />
              </div>
            </div>
          </div>

          {/* 弹窗固定底栏 */}
          <div
            style={{
              padding: isMobile
                ? '12px 16px calc(12px + env(safe-area-inset-bottom, 0px))'
                : '14px 22px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              justifyContent: 'flex-end',
              flexWrap: 'wrap',
              gap: '8px',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={closeManualModal}
              disabled={manualSubmitting}
              className="bm-btn bm-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleSubmitManualNotice()}
              disabled={manualSubmitting}
              className="bm-btn bm-btn-primary"
            >
              {manualSubmitting && (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              )}
              <span>{manualSubmitting ? '提取入库中...' : '导入并自动提取要点'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  // ========== 编辑监控任务弹窗（支持全员协同维护共享任务） ==========
  const renderEditTaskModal = () => {
    if (!editingTask) return null;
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
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1110,
          background: 'rgba(15, 23, 42, 0.46)',
          backdropFilter: 'blur(2px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: isMobile ? '12px' : '16px',
        }}
        onClick={closeEditModal}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="bm-popover"
          style={{
            width: 'min(700px, calc(100vw - 24px))',
            maxWidth: 'calc(100vw - 24px)',
            maxHeight: '90dvh',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          {/* 弹窗头部 */}
          <div
            style={{
              padding: isMobile ? '14px 16px 12px' : '18px 22px 14px',
              borderBottom: '1px solid var(--color-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: '12px',
              flexShrink: 0,
            }}
          >
            <div>
              <h3 className="bm-section-title" style={{ fontSize: '16px' }}>
                <Edit3 size={16} color="var(--color-primary)" />
                <span>编辑监控任务</span>
              </h3>
              <div className="bm-section-meta" style={{ marginTop: '3px' }}>
                该任务为团队共享任务，保存修改后将对团队全体成员生效
              </div>
            </div>
            <button
              type="button"
              onClick={closeEditModal}
              disabled={savingEditTask}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              title="关闭"
            >
              <X size={16} />
            </button>
          </div>

          {/* 内联报错条 */}
          {editTaskError && (
            <div style={{ padding: isMobile ? '12px 16px 0' : '14px 22px 0', flexShrink: 0 }}>
              <div
                className="bm-callout bm-callout-danger"
                style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>{editTaskError}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setEditTaskError('')}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '24px', height: '24px', color: 'inherit' }}
                  aria-label="关闭编辑错误提示"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}

          {/* 滚动表单区 */}
          <div
            style={{
              flex: 1,
              overflowY: 'auto',
              padding: isMobile ? '14px 16px' : '18px 22px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                gap: '12px',
              }}
            >
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  任务名称 *
                </label>
                <input
                  type="text"
                  value={editTaskName}
                  onChange={(e) => {
                    setEditTaskName(e.target.value);
                    if (editTaskError) setEditTaskError('');
                  }}
                  placeholder="如：电网与算力中心项目监控"
                  className="bm-input"
                />
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  包含以下任一关键词（逗号分隔）*
                </label>
                <input
                  type="text"
                  value={editTaskKeywords}
                  onChange={(e) => {
                    setEditTaskKeywords(e.target.value);
                    if (editTaskError) setEditTaskError('');
                  }}
                  placeholder="智慧城市, 算力, 变电站"
                  className="bm-input"
                />
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(3, minmax(0, 1fr))',
                gap: '12px',
              }}
            >
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  发布时间范围
                </label>
                <select
                  value={editTaskLookback}
                  onChange={(e) => setEditTaskLookback(Number(e.target.value))}
                  className="bm-select"
                >
                  {spanOptions.map((sp) => (
                    <option key={sp.code} value={sp.hours}>
                      {sp.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  检测频率
                </label>
                <select
                  value={editTaskInterval}
                  onChange={(e) => setEditTaskInterval(Number(e.target.value))}
                  className="bm-select"
                >
                  {buildIntervalOptions(editTaskInterval).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  查找深度
                </label>
                <select
                  value={editTaskMaxPages}
                  onChange={(e) => setEditTaskMaxPages(Number(e.target.value))}
                  className="bm-select"
                >
                  {DEPTH_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 关注地区范围 */}
            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '6px' }}>
                关注地区范围（可多选，不选则覆盖全网核心检索源）
              </label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {regionList.map((reg) => {
                  const selected = editTaskRegions.includes(reg.region);
                  return (
                    <button
                      type="button"
                      key={reg.region}
                      onClick={() => toggleEditTaskRegion(reg.region)}
                      className={`bm-btn bm-btn-sm ${selected ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                    >
                      {selected ? <Check size={12} /> : <Plus size={12} />}
                      <span>
                        {reg.region} ({reg.source_count})
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 任务开关 & 本机 AI 挑标匹配阈值 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                flexWrap: 'wrap',
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
              }}
            >
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontSize: '13px',
                  fontWeight: 500,
                  color: 'var(--color-text)',
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
              >
                <input
                  type="checkbox"
                  checked={editTaskEnabled}
                  onChange={(e) => setEditTaskEnabled(e.target.checked)}
                />
                <span>开启自动定时巡检</span>
              </label>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12.5px',
                  color: 'var(--color-text-secondary)',
                }}
                title="调整点击「AI挑标」时的默认匹配阈值（与标讯库 AI 智能挑标共享）"
              >
                <span>AI 挑标默认阈值</span>
                <select
                  value={aiMatchThreshold}
                  onChange={(e) => setAiMatchThreshold(Number(e.target.value))}
                  className="bm-select bm-select-sm"
                  style={{ width: 'auto' }}
                >
                  {buildThresholdOptions(aiMatchThreshold).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* 高级筛选、指定站点与推送设置 */}
            <details
              open={editAdvancedCount > 0}
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
              }}
            >
              <summary
                style={{
                  cursor: 'pointer',
                  userSelect: 'none',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                <span>高级筛选、指定站点与推送设置（可选）</span>
                {editAdvancedCount > 0 && (
                  <span className="bm-badge bm-badge-primary" style={{ height: '19px', fontSize: '11px' }}>
                    已配置 {editAdvancedCount} 项
                  </span>
                )}
              </summary>

              <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                    gap: '12px',
                  }}
                >
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      必须同时包含（可选）
                    </label>
                    <input
                      type="text"
                      value={editTaskMustContain}
                      onChange={(e) => setEditTaskMustContain(e.target.value)}
                      placeholder="如：招标, 系统"
                      className="bm-input"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      排除以下关键词（可选）
                    </label>
                    <input
                      type="text"
                      value={editTaskExclude}
                      onChange={(e) => setEditTaskExclude(e.target.value)}
                      placeholder="如：流标, 废标, 已结束"
                      className="bm-input"
                    />
                  </div>
                </div>

                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      flexWrap: 'wrap',
                      marginBottom: '6px',
                    }}
                  >
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: 0 }}>
                      指定内置招采站点（已选 {editTaskSources.length} / {catalog?.sources.length || 0}）
                    </label>
                    <select
                      aria-label="按地区筛选可选站点"
                      value={editTaskSiteRegionFilter}
                      onChange={(e) => setEditTaskSiteRegionFilter(e.target.value)}
                      className="bm-select bm-select-sm"
                      style={{ width: isMobile ? '100%' : 'auto', maxWidth: '100%' }}
                    >
                      <option value="all">全部地区站点</option>
                      {regionList.map((reg) => (
                        <option key={reg.region} value={reg.region}>
                          {reg.region}（{reg.source_count} 站）
                        </option>
                      ))}
                    </select>
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile
                        ? 'minmax(0, 1fr)'
                        : 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))',
                      gap: '6px',
                      maxHeight: '180px',
                      overflowY: 'auto',
                      padding: '10px',
                      background: 'var(--color-surface)',
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                    }}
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
                          <label
                            key={src.id}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              fontSize: '12.5px',
                              cursor: 'pointer',
                              color: 'var(--color-text-body)',
                              padding: '3px 4px',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleEditTaskSource(src.id)}
                            />
                            <span
                              style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                              title={`[${src.region || '全国'}] ${src.name} (${src.industry})`}
                            >
                              [{src.region || '全国'}] {src.name}
                            </span>
                          </label>
                        );
                      })}
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                    gap: '12px',
                  }}
                >
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      自定义监控网址（可选）
                    </label>
                    <input
                      type="text"
                      value={editTaskCustomSites}
                      onChange={(e) => setEditTaskCustomSites(e.target.value)}
                      placeholder="https://example.gov.cn/zbgg, https://..."
                      className="bm-input"
                    />
                  </div>
                  <div>
                    <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                      群机器人推送地址（飞书 / 企微 / 钉钉，可选）
                    </label>
                    <input
                      type="url"
                      value={editTaskWebhook}
                      onChange={(e) => setEditTaskWebhook(e.target.value)}
                      placeholder="选填：https://open.feishu.cn/open-apis/bot/v2/hook/..."
                      className="bm-input"
                    />
                  </div>
                </div>
              </div>
            </details>
          </div>

          {/* 弹窗固定底栏 */}
          <div
            style={{
              padding: isMobile
                ? '12px 16px calc(12px + env(safe-area-inset-bottom, 0px))'
                : '14px 22px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              justifyContent: 'flex-end',
              flexWrap: 'wrap',
              gap: '8px',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={closeEditModal}
              disabled={savingEditTask}
              className="bm-btn bm-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleSaveEditTask()}
              disabled={savingEditTask}
              className="bm-btn bm-btn-primary"
            >
              {savingEditTask && (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              )}
              <span>{savingEditTask ? '保存中...' : '保存修改'}</span>
            </button>
          </div>
        </div>
      </div>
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
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1120,
          background: 'rgba(15, 23, 42, 0.48)',
          backdropFilter: 'blur(2px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: isMobile ? '12px' : '16px',
        }}
        onClick={closeConfirmModal}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="bm-popover"
          style={{
            width: 'min(480px, calc(100vw - 24px))',
            maxWidth: 'calc(100vw - 24px)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '16px 20px 12px',
              borderBottom: '1px solid var(--color-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
            }}
          >
            <h3 className="bm-section-title" style={{ fontSize: '15.5px', color: 'var(--color-danger)' }}>
              <AlertTriangle size={17} />
              <span>确认删除共享监控任务</span>
            </h3>
            <button
              type="button"
              onClick={closeConfirmModal}
              disabled={isDeleting}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              title="关闭"
            >
              <X size={16} />
            </button>
          </div>

          <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ fontSize: '13.5px', color: 'var(--color-text)', lineHeight: 1.6 }}>
              确定要删除监控任务 <strong>「{confirmDeleteTask.name}」</strong> 吗？
            </div>
            <div className="bm-callout bm-callout-danger" style={{ alignItems: 'flex-start', fontSize: '12.5px' }}>
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                <strong>删除监控任务将同时清理该任务已采集入库的共享标讯</strong>，操作不可撤销，且会影响团队全体成员。
              </span>
            </div>
            {deleteTaskError && (
              <div className="bm-callout bm-callout-danger" style={{ fontSize: '12.5px' }}>
                <span>{deleteTaskError}</span>
              </div>
            )}
          </div>

          <div
            style={{
              padding: '12px 20px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '8px',
            }}
          >
            <button
              type="button"
              onClick={closeConfirmModal}
              disabled={isDeleting}
              className="bm-btn bm-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmDeleteTask()}
              disabled={isDeleting}
              className="bm-btn bm-btn-danger"
            >
              {isDeleting && <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />}
              <span>{isDeleting ? '删除中...' : '确认删除任务及标讯'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  // ========== 页面主结构 ==========
  return (
    <div className="bm-page">
      {/* 页面头部 */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <h2 className="bm-page-title">招投标标讯中心</h2>
          <p className="bm-page-subtitle">
            全网招采商机发现、AI 智能挑标与一键立项
          </p>
        </div>

        <div className="bm-page-header-actions" style={{ flexWrap: 'wrap' }}>
          <Tooltip
            title="共享协作说明"
            content="标讯搜索库与定时监控任务由团队共享维护（仅管理员可删除）；点击「一键立项」创建的投标项目归个人所有。"
          >
            <span className="bm-badge bm-badge-primary" style={{ height: '26px', padding: '0 10px' }}>
              团队共享标讯池 · 一键立项归个人
            </span>
          </Tooltip>
          {catalog && (
            <Tooltip
              title="官方招采站点"
              content="覆盖全国及北京、广东、山东、四川、湖南等省市官方招采网、公共资源交易平台与央国企采购网"
            >
              <span className="bm-badge bm-badge-neutral" style={{ height: '26px', padding: '0 10px' }}>
                已覆盖 <strong style={{ color: 'var(--color-text)' }}>{regionList.length}</strong> 个地区 /{' '}
                <strong style={{ color: 'var(--color-text)' }}>{catalog.sources.length}</strong> 个招采官网
              </span>
            </Tooltip>
          )}
        </div>
      </div>

      <PageHelpGuide id="news-help-guide" moduleKey="news" />

      {/* 全局提示与报错 */}
      {toastMsg && (
        <div
          className="bm-callout bm-callout-success"
          style={{ alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>{toastMsg}</span>
          </span>
          <button
            type="button"
            onClick={() => setToastMsg('')}
            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            style={{ width: '24px', height: '24px', color: 'inherit' }}
            aria-label="关闭提示"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {error && (() => {
        const llmRelated = isLlmConfigErrorText(error);
        const displayError =
          llmRelated && !canManageLlm && !error.includes('管理员')
            ? `${error}（请联系管理员配置 AI 模型）`
            : error;
        return (
          <div
            className="bm-callout bm-callout-danger"
            style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: '1 1 240px' }}>
              <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              <span>{displayError}</span>
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
              {llmRelated && canManageLlm && (
                <button
                  type="button"
                  onClick={() => navigate('/settings?tab=llm')}
                  className="bm-btn bm-btn-danger bm-btn-sm"
                  style={{ height: '26px', padding: '0 10px' }}
                >
                  前往配置模型
                </button>
              )}
              <button
                type="button"
                onClick={() => setError('')}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                style={{ width: '24px', height: '24px', color: 'inherit' }}
                aria-label="关闭错误提示"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        );
      })()}

      {/* 后台一键立项实时进度横幅 */}
      {convertProgress && (
        <div
          className="bm-card bm-card-pad"
          style={{
            borderColor: 'var(--color-primary-border, rgba(37, 99, 235, 0.25))',
            background: 'var(--color-primary-light, rgba(37, 99, 235, 0.05))',
            padding: '12px 16px',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap',
              marginBottom: '8px',
            }}
          >
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0, fontSize: '13px', fontWeight: 600, color: 'var(--color-primary-hover)' }}>
              <Loader2 size={15} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
              <span>
                正在后台立项《{convertProgress.title}》：{convertProgress.message}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                {Math.max(5, Math.min(99, Math.round(convertProgress.progress * 100)))}%
                {convertProgress.elapsedSeconds > 0 ? ` · 已耗时 ${convertProgress.elapsedSeconds}s` : ''}
              </span>
              <button
                type="button"
                onClick={() => void handleCancelConvert()}
                disabled={Boolean(cancellingTaskMap['convert'])}
                className="bm-btn bm-btn-soft bm-btn-sm"
                style={{ height: '24px', padding: '0 10px' }}
              >
                {cancellingTaskMap['convert'] ? '取消中...' : '取消立项'}
              </button>
            </div>
          </div>
          <div
            style={{
              width: '100%',
              height: '6px',
              borderRadius: '999px',
              background: 'var(--color-border)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${Math.max(5, Math.min(99, Math.round(convertProgress.progress * 100)))}%`,
                height: '100%',
                background: 'var(--color-primary)',
                transition: 'width 260ms ease',
              }}
            />
          </div>
        </div>
      )}

      {/* 后台一键立项完成横幅（跨 Tab 切回可见） */}
      {!convertProgress && completedConvertProject && (
        <div
          className="bm-callout bm-callout-success"
          style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>
              {completedConvertProject.alreadyExists
                ? `《${completedConvertProject.name}》此前已立项，可直接进入招标解读`
                : `已为您完成《${completedConvertProject.name}》立项并拉取公开附件`}
              {completedConvertProject.warnings && completedConvertProject.warnings.length > 0
                ? `（提示：${completedConvertProject.warnings[0]}）`
                : ''}
            </span>
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <button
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
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              <span>点击前往招标解读</span>
              <ArrowRight size={13} />
            </button>
            <button
              type="button"
              onClick={() => {
                setCompletedConvertProject(null);
                patchNewsSnapshot({ completedConvertProject: null });
              }}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              style={{ width: '24px', height: '24px', color: 'inherit' }}
              aria-label="关闭立项完成提示"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* 四大核心标签页导航（悬停 Tooltip 完整说明数据来源与模块衔接） */}
      <div
        className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
        role="tablist"
        aria-label="资讯中心功能模块"
        style={
          isMobile
            ? {
                alignSelf: 'stretch',
                width: '100%',
                maxWidth: '100%',
                overflowX: 'auto',
                flexWrap: 'nowrap',
                whiteSpace: 'nowrap',
              }
            : { flexWrap: 'wrap' }
        }
      >
        {(
          [
            {
              key: 'notices' as NewsTab,
              label: '标讯搜索库',
              count: noticesTotal,
              icon: <Search size={14} />,
              tip: '检索团队共享标讯库中已保存的全部历史标讯（如需获取官网最新公告请前往「源头直采」）；支持按地区、预算区间、公告类型筛选，以及 AI 智能挑标、导出 Excel 和一键立项。',
            },
            {
              key: 'crawler' as NewsTab,
              label: '源头直采',
              count: catalog?.sources.length || 0,
              icon: <Globe size={14} />,
              tip: '选择地区与业务关键词，实时前往全国及各省市招采官网查找最新公开公告，自动去重后存入「标讯搜索库」。',
            },
            {
              key: 'today-hot' as NewsTab,
              label: '今日热点/商机',
              count: hotStats.total,
              icon: <TrendingUp size={14} />,
              tip: '从今日新入库的标讯中自动提炼重点项目——「热点」综合预算规模与关注度排序；「商机」来自监控任务命中或 AI 智能挑标高匹配推荐。',
            },
            {
              key: 'tasks' as NewsTab,
              label: '自动化监控',
              count: tasks.length,
              icon: <Bell size={14} />,
              tip: '配置团队长期关注的地区、站点与筛选条件，后台定时自动更新最新标讯、去重入库并推送提醒。',
            },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.key;
          return (
            <Tooltip key={tab.key} title={tab.label} content={tab.tip}>
              <button
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.key)}
                className={`bm-segmented-item${active ? ' is-active' : ''}`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                <span className="bm-tab-count">{tab.count}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>

      {/* 标签内容 */}
      {activeTab === 'notices' && renderNoticesTab()}
      {activeTab === 'crawler' && renderCrawlerTab()}
      {activeTab === 'today-hot' && renderTodayHotTab()}
      {activeTab === 'tasks' && renderTasksTab()}

      {/* 抽屉与弹窗 */}
      {renderDetailDrawer()}
      {renderManualModal()}
      {renderEditTaskModal()}
      {renderDeleteTaskModal()}
    </div>
  );
}
