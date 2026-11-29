import { useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react';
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
  Hash,
  Phone,
  User,
  FileText,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Copy,
  CheckCircle2,
  Layers,
  Sparkles,
  Download,
  ArrowRight,
  ClipboardPaste,
  Compass,
  Send,
} from 'lucide-react';
import {
  newsApi,
  projectApi,
  getApiErrorMessage,
  showDesktopNotification,
  type TenderCatalogResponse,
  type TenderNoticeItem,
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

const COMPANY_PROFILE_STORAGE_KEY = 'bidmaster_news_company_profile';

const FALLBACK_SPANS = [
  { code: '1d', label: '最近 1 天', hours: 24 },
  { code: '3d', label: '最近 3 天', hours: 72 },
  { code: '7d', label: '最近 7 天', hours: 168 },
  { code: '14d', label: '最近 14 天', hours: 336 },
];

const PACE_OPTIONS = [
  { value: 'fast', label: '快速（推荐）' },
  { value: 'normal', label: '正常（稳健）' },
  { value: 'calm', label: '从容（低频防封）' },
];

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
  if (item.status === 'running') return `${shortName} 采集中...`;
  if (item.status === 'ok') {
    const count = item.crawled_count ?? 0;
    const dup = item.duplicates ?? 0;
    if (count > 0) return `${shortName} +${count}`;
    if (dup > 0) return `${shortName} 已去重 ${dup}`;
    return `${shortName} 0 条`;
  }
  if (item.status === 'blocked') return `${shortName} 验证码跳过`;
  if (item.status === 'manual') return `${shortName} 网页端查看`;
  return `${shortName} 异常`;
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
        暂无清洗后的公告正文，可点击上方原文链接查看原网页或使用“编辑整理字段”补充信息。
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
  const setProjects = useAppStore((s) => s.setProjects);
  const setCurrentProject = useAppStore((s) => s.setCurrentProject);

  // 导航与全局反馈
  const [activeTab, setActiveTab] = useState<NewsTab>('notices');
  const [error, setError] = useState<string>('');
  const [toastMsg, setToastMsg] = useState<string>('');

  // 目录元数据（六张网、16 源头、时间窗口、公告类型、省份、浏览器状态）
  const [catalog, setCatalog] = useState<TenderCatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  // ========== Tab 1: 标讯搜索库 ==========
  const [showPortalNav, setShowPortalNav] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchNet, setSearchNet] = useState('');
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
  const [noticesLoading, setNoticesLoading] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);
  const [showAiPickPanel, setShowAiPickPanel] = useState(false);
  const [aiPickThreshold, setAiPickThreshold] = useState<number>(0.6);
  const [aiPickLimit, setAiPickLimit] = useState<number>(30);
  const [aiPickLoading, setAiPickLoading] = useState(false);
  const [aiPickResult, setAiPickResult] = useState<NoticeAIPickResponse | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingNoticeId, setDeletingNoticeId] = useState<string | null>(null);
  const [convertingId, setConvertingId] = useState<string | null>(null);

  // ========== Tab 2: 六张网采集台 ==========
  const [crawlerNetFilter, setCrawlerNetFilter] = useState<string>('all');
  const [crawlLookbackHours, setCrawlLookbackHours] = useState<number>(72);
  const [crawlKeywords, setCrawlKeywords] = useState('');
  const [crawlMustContain, setCrawlMustContain] = useState('');
  const [crawlExclude, setCrawlExclude] = useState('');
  const [crawlMaxPages, setCrawlMaxPages] = useState<number>(2);
  const [crawlPace, setCrawlPace] = useState<string>('fast');
  const [crawlStrictFilter, setCrawlStrictFilter] = useState<boolean>(false);
  const [crawlingTarget, setCrawlingTarget] = useState<string>(''); // '' | 'net:...' | source.id
  const [crawlProgress, setCrawlProgress] = useState<CrawlProgressState | null>(null);
  const [crawlReport, setCrawlReport] = useState<CrawlReportState | null>(null);
  const [resettingBreakerId, setResettingBreakerId] = useState<string>('');
  const crawlAbortRef = useRef<AbortController | null>(null);

  // ========== Tab 3: 今日热点/商机 ==========
  const [hotItems, setHotItems] = useState<HotItem[]>([]);
  const [hotCategory, setHotCategory] = useState<HotCategory>('all');
  const [hotLoading, setHotLoading] = useState(false);
  const [hotRefreshing, setHotRefreshing] = useState(false);
  const [hotStats, setHotStats] = useState({ total: 0, hot_count: 0, business_count: 0, date: '' });

  // ========== Tab 4: 定时监控任务 ==========
  const [tasks, setTasks] = useState<MonitorTaskItem[]>([]);
  const [schedulerStatus, setSchedulerStatus] = useState<NewsSchedulerStatus | null>(null);
  const [showAddTask, setShowAddTask] = useState(false);
  const [newTaskName, setNewTaskName] = useState('');
  const [newTaskKeywords, setNewTaskKeywords] = useState('');
  const [newTaskExclude, setNewTaskExclude] = useState('');
  const [newTaskMustContain, setNewTaskMustContain] = useState('');
  const [newTaskNets, setNewTaskNets] = useState<string[]>([]);
  const [newTaskSources, setNewTaskSources] = useState<string[]>([]);
  const [newTaskCustomSites, setNewTaskCustomSites] = useState('');
  const [newTaskWebhook, setNewTaskWebhook] = useState('');
  const [newTaskLookback, setNewTaskLookback] = useState<number>(72);
  const [newTaskMaxPages, setNewTaskMaxPages] = useState<number>(2);
  const [newTaskInterval, setNewTaskInterval] = useState<number>(60);
  const [creatingTask, setCreatingTask] = useState(false);
  const [runningTaskId, setRunningTaskId] = useState<string>('');
  const [taskActionLabel, setTaskActionLabel] = useState<string>('');
  const [companyProfile, setCompanyProfile] = useState<string>(() => {
    try {
      return localStorage.getItem(COMPANY_PROFILE_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [semanticThreshold, setSemanticThreshold] = useState<number>(0.6);
  const [taskPreviewTitle, setTaskPreviewTitle] = useState<string>('');
  const [taskPreviewTaskId, setTaskPreviewTaskId] = useState<string>('');
  const [taskPreviewItems, setTaskPreviewItems] = useState<TenderNoticeItem[]>([]);
  const prevTaskRunMapRef = useRef<Map<string, string>>(new Map());
  const prevTotalCountRef = useRef<number | null>(null);
  const taskPollBootedRef = useRef(false);

  // ========== 右侧结构化详情抽屉 ==========
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerNotice, setDrawerNotice] = useState<TenderNoticeItem | null>(null);
  const [drawerLoading, setDrawerLoading] = useState(false);
  const [downloadAnnexOnConvert, setDownloadAnnexOnConvert] = useState(true);
  const [copiedFingerprint, setCopiedFingerprint] = useState(false);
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

  // ESC 关闭抽屉或弹窗
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (manualModalOpen) {
          setManualModalOpen(false);
        } else if (drawerOpen) {
          setDrawerOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen, manualModalOpen]);

  // ========== 数据加载 ==========
  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const res = await newsApi.getCatalog();
      setCatalog(res.data);
    } catch (e) {
      setError(getApiErrorMessage(e, '加载六张网源头目录失败'));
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

  const loadNotices = useCallback(
    async (overrides?: {
      q?: string;
      biz_net?: string;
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
      setNoticesLoading(true);
      try {
        const qVal = overrides?.q !== undefined ? overrides.q : searchQ;
        const netVal = overrides?.biz_net !== undefined ? overrides.biz_net : searchNet;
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
          biz_net: netVal || undefined,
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
        setNotices(res.data.items || []);
        setNoticesTotal(res.data.total || 0);
        // 在无筛选条件下记录库内总量快照，供后台定时巡检轮询比对新入库条数
        if (
          !qVal.trim() &&
          !netVal &&
          !typeVal &&
          !areaVal &&
          !srcVal &&
          !annexVal &&
          !unexpiredVal &&
          !budgetRangeVal &&
          !taskVal
        ) {
          prevTotalCountRef.current = res.data.total || 0;
        }
      } catch (e) {
        setError(getApiErrorMessage(e, '检索标讯库失败'));
      } finally {
        setNoticesLoading(false);
      }
    },
    [
      searchQ,
      searchNet,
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
      setError(getApiErrorMessage(e, '加载监控任务失败'));
    }
  }, []);

  const loadTodayHot = useCallback(async (category: HotCategory = hotCategory) => {
    setHotLoading(true);
    try {
      const res = await newsApi.todayHot(category, 50);
      const data = res.data;
      setHotItems(data.items || []);
      setHotStats({
        total: data.total || 0,
        hot_count: data.hot_count || 0,
        business_count: data.business_count || 0,
        date: data.date || '',
      });
    } catch (e) {
      setError(getApiErrorMessage(e, '加载今日热点失败'));
    } finally {
      setHotLoading(false);
    }
  }, [hotCategory]);

  useEffect(() => {
    void loadCatalog();
    void loadTasks();
    void loadSchedulerStatus();
    void loadNotices({ page: 1 });
    return () => {
      crawlAbortRef.current?.abort();
    };
    // 仅在首次挂载时拉取基础目录、任务、调度状态与首页标讯
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 每 60s 轻量检查内置自动巡检状态与定时任务更新，发现后台巡检新入库标讯时弹出桌面通知
  useEffect(() => {
    const timer = window.setInterval(async () => {
      try {
        const [schedRes, tasksRes] = await Promise.all([
          newsApi.getSchedulerStatus(),
          newsApi.listTasks(),
        ]);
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
          const nextTotal = probeRes.data.total || 0;
          const prevTotal = prevTotalCountRef.current;
          prevTotalCountRef.current = nextTotal;
          if (prevTotal !== null && nextTotal > prevTotal) {
            const added = nextTotal - prevTotal;
            const firstTitle = probeRes.data.items?.[0]?.title || '';
            const taskNames = updatedTasks.map((t) => t.name).slice(0, 2).join('、');
            void showDesktopNotification(
              `发现 ${added} 条新招投标商机`,
              firstTitle ? `监控任务「${taskNames}」命中：${firstTitle}` : `监控任务「${taskNames}」自动巡检新增 ${added} 条标讯`,
            );
            void loadNotices();
            void loadTodayHot();
          }
        }
      } catch {
        // 静默忽略轮询网络抖动
      }
    }, 60000);
    return () => window.clearInterval(timer);
  }, [loadNotices, loadTodayHot]);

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

  const netMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of catalog?.nets || []) {
      map.set(n.id, n.name);
    }
    return map;
  }, [catalog]);

  const openBreakerCount = useMemo(() => {
    return (catalog?.sources || []).filter((s) => s.breaker?.circuit_open).length;
  }, [catalog]);

  const totalPages = Math.max(1, Math.ceil(noticesTotal / searchPageSize));

  // ========== 标讯详情抽屉操作 ==========
  const openNoticeDrawer = async (item: Partial<TenderNoticeItem> & { id?: string; title: string; url: string }) => {
    setError('');
    setIsEditingNotice(false);
    setCopiedFingerprint(false);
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

    if (!item.id) return;

    setDrawerLoading(true);
    try {
      const res = await newsApi.getNoticeDetail(item.id);
      if (res.data?.notice) {
        setDrawerNotice(res.data.notice);
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '加载标讯详情失败'));
    } finally {
      setDrawerLoading(false);
    }
  };

  const handleStartEditNotice = () => {
    if (!drawerNotice) return;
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
    setError('');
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
      showToast('结构化字段修正已保存');
    } catch (e) {
      setError(getApiErrorMessage(e, '保存字段修正失败'));
    } finally {
      setSavingNoticeEdit(false);
    }
  };

  const handleDeleteNotice = async (noticeId: string) => {
    setDeletingNoticeId(noticeId);
    setError('');
    try {
      await newsApi.deleteNotice(noticeId);
      setConfirmDeleteId(null);
      if (drawerNotice?.id === noticeId) {
        setDrawerOpen(false);
        setDrawerNotice(null);
      }
      showToast('标讯已删除');
      await loadNotices();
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
    if (!notice.id) {
      setError('该记录尚未入库，无法直接立项，请先从标讯搜索库中打开');
      return;
    }
    setConvertingId(notice.id);
    setError('');
    try {
      const res = await newsApi.convertToProject(notice.id, {
        download_attachments: downloadAttachments,
      });
      if (res.data?.success && res.data.project_id) {
        try {
          const listRes = await projectApi.list();
          setProjects(listRes.data.projects || []);
        } catch {
          // 刷新项目列表失败不阻断跳转
        }
        setCurrentProject(res.data.project_id);
        setDrawerOpen(false);
        navigate('/interpret');
      } else {
        setError('立项失败，未返回有效项目编号');
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '一键立项进入招标解读失败'));
    } finally {
      setConvertingId(null);
    }
  };

  const handleCopyFingerprint = async (fp: string) => {
    if (!fp) return;
    try {
      await navigator.clipboard.writeText(fp);
      setCopiedFingerprint(true);
      window.setTimeout(() => setCopiedFingerprint(false), 2000);
    } catch {
      showToast(`指纹：${fp}`);
    }
  };

  // ========== 标讯搜索库交互 ==========
  const handleSelectSearchNet = (netId: string) => {
    setSearchNet(netId);
    setSearchSourceId('');
    setSearchPage(1);
    void loadNotices({ biz_net: netId, source_id: '', page: 1 });
  };

  const handleSearchSubmit = () => {
    setSearchPage(1);
    void loadNotices({ page: 1 });
  };

  const handleSearchReset = () => {
    setSearchQ('');
    setSearchNet('');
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
      biz_net: '',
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
        biz_net: searchNet || undefined,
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
      setError(getApiErrorMessage(e, '导出 Excel 失败'));
    } finally {
      setExportingExcel(false);
    }
  };

  const handleAiPickNotices = async () => {
    const profile = companyProfile.trim();
    if (!profile) {
      setError('请先填写本公司主营业务、核心产品与资质画像，再执行 AI 智能挑标');
      return;
    }
    setAiPickLoading(true);
    setError('');
    try {
      const res = await newsApi.aiPickNotices({
        company_profile: profile,
        threshold: aiPickThreshold,
        limit: aiPickLimit,
        q: searchQ.trim() || undefined,
        biz_net: searchNet || undefined,
        source_id: searchSourceId || undefined,
        notice_type: searchNoticeType || undefined,
        area: searchArea || undefined,
        only_unexpired: searchOnlyUnexpired,
      });
      if (!res.data?.success) {
        setError(res.data?.error || 'AI 智能挑标失败，请检查模型配置');
        return;
      }
      setAiPickResult(res.data);
      const matched = res.data.matched_count ?? (res.data.items?.length || 0);
      const scanned = res.data.scanned_count ?? 0;
      showToast(`AI 智能挑标完成：评估 ${scanned} 条标讯，命中 ${matched} 条高匹配商机`);
      void loadNotices();
    } catch (e) {
      setError(getApiErrorMessage(e, 'AI 智能挑标失败'));
    } finally {
      setAiPickLoading(false);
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
    setError('');
    if (preselectSourceId && sourceMap.has(preselectSourceId)) {
      setManualSourceId(preselectSourceId);
      setManualCustomSource('');
    }
    setManualModalOpen(true);
  };

  const handleJumpToNoticesResetAll = () => {
    setSearchQ('');
    setSearchNet('');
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
      biz_net: '',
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
      setError('请至少填写公告标题或粘贴公告正文');
      return;
    }
    setManualSubmitting(true);
    setError('');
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
      setManualTitle('');
      setManualUrl('');
      setManualSourceId('custom');
      setManualCustomSource('');
      setManualPubDate(getTodayIso());
      setManualProjectCode('');
      setManualContent('');

      if (res.data?.duplicate) {
        showToast('检测到相同链接或标题指纹的已有标讯，已为您打开既有记录');
      } else {
        showToast('导入成功！系统已自动完成 6 级正则结构化提取并入库');
      }
      await loadNotices({ page: 1 });
      setSearchPage(1);
      if (res.data?.notice) {
        setDrawerNotice(res.data.notice);
        setIsEditingNotice(false);
        setDrawerOpen(true);
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '粘贴导入公告失败'));
    } finally {
      setManualSubmitting(false);
    }
  };

  // ========== 六张网采集台操作（SSE 实时流式进度 + 优雅降级） ==========
  const handleCancelCrawlWait = () => {
    crawlAbortRef.current?.abort();
    crawlAbortRef.current = null;
    setCrawlProgress(null);
    setCrawlingTarget('');
    showToast('已取消等待本次采集进度（已完成入库的标讯已保存在标讯搜索库）');
  };

  const executeStreamCrawl = async (
    targetKey: string,
    targetLabel: string,
    estimatedTotal: number,
    payload: {
      source_ids?: string[];
      biz_nets?: string[];
    },
  ) => {
    crawlAbortRef.current?.abort();
    const controller = new AbortController();
    crawlAbortRef.current = controller;

    setCrawlingTarget(targetKey);
    setError('');
    const kw = crawlKeywords.trim();
    setCrawlProgress({
      targetLabel,
      totalSources: Math.max(1, estimatedTotal),
      completedSources: 0,
      items: [],
    });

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
        {
          ...payload,
          keywords: kw || undefined,
          must_contain_keywords: crawlMustContain.trim() || undefined,
          exclude_keywords: crawlExclude.trim() || undefined,
          lookback_hours: crawlLookbackHours,
          max_pages: crawlMaxPages,
          pace: crawlPace,
          strict_filter: crawlStrictFilter,
        },
        handleStreamEvent,
        controller.signal,
      );
      setCrawlProgress(null);
      setCrawlReport({ targetLabel, usedKeywords: kw, data });
      const savedCount = data.saved_count ?? 0;
      showToast(`「${targetLabel}」采集完成，新增入库 ${savedCount} 条`);
      if (savedCount > 0) {
        const firstTitle = data.results?.[0]?.title || '';
        void showDesktopNotification(
          `采集完成：新增 ${savedCount} 条招投标商机`,
          firstTitle ? `来源「${targetLabel}」：${firstTitle}` : `「${targetLabel}」已新增入库 ${savedCount} 条标讯`,
        );
      }
      void loadCatalog();
      void loadNotices({ page: 1 });
    } catch (e) {
      if (controller.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
        return;
      }
      setCrawlProgress(null);
      setError(getApiErrorMessage(e, `采集「${targetLabel}」失败`));
    } finally {
      if (crawlAbortRef.current === controller) {
        crawlAbortRef.current = null;
      }
      setCrawlingTarget('');
    }
  };

  const handleDirectCrawlSource = async (source: TenderSourceSpec) => {
    await executeStreamCrawl(source.id, source.name, 1, {
      source_ids: [source.id],
    });
  };

  const handleDirectCrawlNet = async (netId: string, label: string) => {
    const sources = catalog?.sources || [];
    const targetCount =
      netId === 'all' ? sources.length : sources.filter((s) => s.net_id === netId).length;
    const payload =
      netId === 'all'
        ? { source_ids: sources.map((s) => s.id) }
        : { biz_nets: [netId] };
    await executeStreamCrawl(`net:${netId}`, label, Math.max(1, targetCount), payload);
  };

  const handleResetBreaker = async (sourceId?: string) => {
    setResettingBreakerId(sourceId || '__all__');
    setError('');
    try {
      await newsApi.resetBreaker(sourceId);
      await loadCatalog();
      showToast(sourceId ? '已重置该源头熔断冷却状态' : '已重置全部源头熔断状态');
    } catch (e) {
      setError(getApiErrorMessage(e, '重置熔断失败'));
    } finally {
      setResettingBreakerId('');
    }
  };

  // ========== 今日热点/商机操作 ==========
  const handleRefreshHot = async () => {
    setHotRefreshing(true);
    setError('');
    try {
      const res = await newsApi.refreshHot();
      if (res.data.success) {
        await loadTodayHot();
        void loadNotices();
        showToast('今日热点/商机已刷新');
      } else {
        setError(res.data.message || '刷新失败');
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '刷新今日热点失败'));
    } finally {
      setHotRefreshing(false);
    }
  };

  // ========== 监控任务操作 ==========
  const toggleNewTaskNet = (netId: string) => {
    setNewTaskNets((prev) =>
      prev.includes(netId) ? prev.filter((id) => id !== netId) : [...prev, netId],
    );
  };

  const toggleNewTaskSource = (sourceId: string) => {
    setNewTaskSources((prev) =>
      prev.includes(sourceId) ? prev.filter((id) => id !== sourceId) : [...prev, sourceId],
    );
  };

  const handleAddTask = async () => {
    if (!newTaskName.trim() || !newTaskKeywords.trim()) {
      setError('请填写任务名称与包含关键词');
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
        biz_nets: newTaskNets,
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
      setNewTaskNets([]);
      setNewTaskSources([]);
      setNewTaskCustomSites('');
      setNewTaskWebhook('');
      setNewTaskLookback(72);
      setNewTaskMaxPages(2);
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

  const handleRemoveTask = async (id: string) => {
    setError('');
    try {
      await newsApi.deleteTask(id);
      if (taskPreviewTaskId === id) {
        setTaskPreviewItems([]);
        setTaskPreviewTitle('');
        setTaskPreviewTaskId('');
      }
      showToast('监控任务已删除');
      await loadTasks();
      void loadSchedulerStatus();
    } catch (e) {
      setError(getApiErrorMessage(e, '删除监控任务失败'));
    }
  };

  const handleToggleTask = async (task: MonitorTaskItem) => {
    setError('');
    try {
      await newsApi.updateTask(task.id, { enabled: !task.enabled });
      await loadTasks();
      void loadSchedulerStatus();
    } catch (e) {
      setError(getApiErrorMessage(e, '切换任务状态失败'));
    }
  };

  const handleRunTask = async (task: MonitorTaskItem) => {
    setRunningTaskId(task.id);
    setTaskActionLabel('采集中...');
    setError('');
    try {
      const res = await newsApi.runTask(task.id);
      if (res.data.success) {
        const data = res.data.data || {};
        const saved = data.saved_count ?? 0;
        const crawled = data.total_crawled ?? 0;
        showToast(`「${task.name}」执行完成：扫描 ${crawled} 条，新增入库 ${saved} 条`);
        await loadTasks();
        // 拉取该任务最新落库记录（带完整数据库 ID，支持打开详情和一键立项）
        const listRes = await newsApi.listResults(task.id);
        const items: TenderNoticeItem[] = listRes.data.results || data.results || [];
        setTaskPreviewTitle(`任务「${task.name}」最新采集结果`);
        setTaskPreviewTaskId(task.id);
        setTaskPreviewItems(items);
        if (saved > 0) {
          const firstTitle = items[0]?.title || '';
          void showDesktopNotification(
            `监控任务发现 ${saved} 条新商机`,
            firstTitle ? `任务「${task.name}」：${firstTitle}` : `任务「${task.name}」本次新增入库 ${saved} 条标讯`,
          );
        }
        void loadNotices({ page: 1 });
      } else {
        setError(res.data.error || '执行任务失败');
      }
    } catch (e) {
      setError(getApiErrorMessage(e, `执行任务「${task.name}」失败`));
    } finally {
      setRunningTaskId('');
      setTaskActionLabel('');
    }
  };

  const handleSemanticFilter = async (task: MonitorTaskItem) => {
    setRunningTaskId(task.id);
    setTaskActionLabel('AI筛选中...');
    setError('');
    try {
      const profile = companyProfile.trim();
      if (!profile) {
        showToast('提示：未填写企业画像，本次将按默认规则返回结果，建议先补充企业画像以提升精准度');
      }
      const res = await newsApi.semanticFilter(task.id, profile, semanticThreshold);
      if (res.data.success) {
        const data = res.data.data || {};
        const filtered: TenderNoticeItem[] = data.filtered || [];
        setTaskPreviewTitle(
          `任务「${task.name}」AI 语义过滤结果（阈值 ${(semanticThreshold * 100).toFixed(0)}%，命中 ${filtered.length} 条）`,
        );
        setTaskPreviewTaskId(task.id);
        setTaskPreviewItems(filtered);
        showToast(`AI 语义过滤完成，筛选出 ${filtered.length} 条高相关商机`);
      } else {
        setError(res.data.error || 'AI 语义过滤失败');
      }
    } catch (e) {
      setError(getApiErrorMessage(e, 'AI 语义过滤失败'));
    } finally {
      setRunningTaskId('');
      setTaskActionLabel('');
    }
  };

  const handleViewTaskResults = async (task: MonitorTaskItem) => {
    setError('');
    try {
      const res = await newsApi.listResults(task.id);
      const items: TenderNoticeItem[] = res.data.results || [];
      setTaskPreviewTitle(`任务「${task.name}」历史入库标讯（${items.length} 条）`);
      setTaskPreviewTaskId(task.id);
      setTaskPreviewItems(items);
      if (items.length === 0) {
        showToast('该任务暂无已入库标讯，可先点击“立即爬取”');
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '查看任务结果失败'));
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

  const getHotScoreColor = (score: number) => {
    if (score >= 0.8) return 'var(--color-danger)';
    if (score >= 0.6) return 'var(--color-warning)';
    if (score >= 0.4) return 'var(--color-primary)';
    return 'var(--color-text-secondary)';
  };

  // ========== Tab 1: 标讯搜索库 ==========
  const renderNoticesTab = () => {
    const activeNetSpec = catalog?.nets.find((n) => n.id === searchNet);
    const filteredSourceOptions = searchNet
      ? (catalog?.sources || []).filter((s) => s.net_id === searchNet)
      : catalog?.sources || [];
    const activeFilterCount =
      (searchNet ? 1 : 0) +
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 340px', minWidth: 0 }}>
              <div className="bm-search-box" style={{ flex: 1, minWidth: '220px' }}>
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
                <span>官网直达 ({catalog?.sources.length || 16})</span>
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

          {/* 次行：规整 36px 多维筛选网格 */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(158px, 1fr))',
              gap: '10px',
              alignItems: 'center',
            }}
          >
            <select
              aria-label="按六张网领域筛选"
              value={searchNet}
              onChange={(e) => handleSelectSearchNet(e.target.value)}
              className="bm-select"
            >
              <option value="">全部六张网领域</option>
              {(catalog?.nets || []).map((net) => (
                <option key={net.id} value={net.id}>
                  {net.name} ({net.source_count}源)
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
              aria-label="按省份地区筛选"
              value={searchArea}
              onChange={(e) => {
                setSearchArea(e.target.value);
                setSearchPage(1);
                void loadNotices({ area: e.target.value, page: 1 });
              }}
              className="bm-select"
            >
              <option value="">全部省份地区</option>
              {(catalog?.provinces || []).map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>

            <select
              aria-label="按采集源头筛选"
              value={searchSourceId}
              onChange={(e) => {
                setSearchSourceId(e.target.value);
                setSearchPage(1);
                void loadNotices({ source_id: e.target.value, page: 1 });
              }}
              className="bm-select"
            >
              <option value="">全部采集源头</option>
              {filteredSourceOptions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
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

          {/* 领域说明 / 监控任务筛选状态条 */}
          {(activeNetSpec || searchTaskId) && (
            <div
              style={{
                marginTop: '10px',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              {activeNetSpec && (
                <span className="bm-section-meta" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                  <Layers size={13} color="var(--color-primary)" />
                  <span>{activeNetSpec.summary}</span>
                </span>
              )}
              {searchTaskId && (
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
              )}
            </div>
          )}

          {/* 渐进式披露：16 大官方招投标网站直达导航 */}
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
                  16 大官方招投标网站直达导航
                </span>
                <span className="bm-section-meta">
                  点击可在系统默认浏览器直达官网，复制正文后使用「粘贴网页公告导入」快速结构化入库
                </span>
              </div>
              {(catalog?.nets || []).map((net) => {
                const netSources = (catalog?.sources || []).filter((s) => s.net_id === net.id);
                if (netSources.length === 0) return null;
                return (
                  <div
                    key={net.id}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '128px minmax(0, 1fr)',
                      gap: '10px',
                      alignItems: 'start',
                    }}
                  >
                    <span
                      className="bm-badge bm-badge-neutral"
                      style={{ justifyContent: 'center', height: '26px', marginTop: '2px' }}
                    >
                      {net.name}
                    </span>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      {netSources.map((src) => (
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
              <div>
                <h3 className="bm-section-title">
                  <Sparkles size={16} color="var(--color-primary)" />
                  <span>AI 智能挑标（基于本地标讯库，不重复爬取外网）</span>
                </h3>
                <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                  填写企业画像后直接对当前筛选范围内的标讯逐条打分，落库保存匹配分与一句话推荐理由
                </p>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <label style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <span>匹配阈值</span>
                  <select
                    value={aiPickThreshold}
                    onChange={(e) => setAiPickThreshold(Number(e.target.value))}
                    className="bm-select bm-select-sm"
                    style={{ width: 'auto' }}
                  >
                    <option value={0.5}>50%（宽泛）</option>
                    <option value={0.6}>60%（推荐）</option>
                    <option value={0.7}>70%（精准）</option>
                    <option value={0.8}>80%（严格）</option>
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
                本公司主营业务、核心产品与资质画像（自动本地保存，与定时监控任务共用）
              </label>
              <textarea
                rows={3}
                value={companyProfile}
                onChange={(e) => setCompanyProfile(e.target.value)}
                placeholder="例如：本公司具备电子与智能化一级、电力工程施工总承包二级资质，主营华东及华南地区智慧变电站监控、数据中心算力基础设施、工业物联网及政务数字化平台建设项目，优先关注 200 万以上公开招标项目。"
                className="bm-textarea"
                style={{ minHeight: '72px' }}
              />
            </div>

            <div className="bm-toolbar">
              <span className="bm-section-meta">
                将按上方当前关键词、六张网、公告类型、省份地区及「隐藏已截止」条件筛选待评估标讯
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

            {/* AI 挑标高匹配商机即时结果 */}
            {aiPickResult && (
              <div style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px solid var(--color-border)' }}>
                <div
                  className={`bm-callout ${(aiPickResult.items?.length || 0) > 0 ? 'bm-callout-success' : 'bm-callout-info'}`}
                  style={{ marginBottom: '12px', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Sparkles size={14} style={{ flexShrink: 0 }} />
                    <span>
                      本次共评估 <strong>{aiPickResult.scanned_count ?? 0}</strong> 条标讯，命中{' '}
                      <strong>{aiPickResult.matched_count ?? aiPickResult.items?.length ?? 0}</strong> 条高匹配商机
                      （阈值 ≥ {((aiPickResult.threshold ?? aiPickThreshold) * 100).toFixed(0)}%）
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setAiPickResult(null)}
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
                          <div style={{ flex: '1 1 360px', minWidth: 0 }}>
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
                            <button
                              type="button"
                              onClick={() => void handleConvertToProject(item, true)}
                              disabled={isConverting}
                              className="bm-btn bm-btn-soft bm-btn-sm"
                            >
                              {isConverting ? (
                                <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                              ) : (
                                <FolderPlus size={12} />
                              )}
                              <span>一键立项解读</span>
                            </button>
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <Newspaper size={16} color="var(--color-primary)" />
                <span>结构化标讯列表</span>
              </h3>
              <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                共 {noticesTotal} 条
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
              <div style={{ fontSize: '13px' }}>正在检索结构化标讯库...</div>
            </div>
          ) : notices.length === 0 ? (
            <div className="bm-empty" style={{ padding: '48px 20px' }}>
              <Newspaper size={36} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
              <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                暂无符合条件的招投标公告
              </div>
              <div style={{ fontSize: '13px', maxWidth: '520px', marginBottom: '18px' }}>
                可切换至「六张网采集台」一键抓取源头标讯，或展开「官网直达」复制正文后点击「粘贴网页公告导入」
              </div>
              <div style={{ display: 'inline-flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                <button
                  type="button"
                  onClick={() => setActiveTab('crawler')}
                  className="bm-btn bm-btn-primary"
                >
                  <Globe size={14} />
                  <span>前往六张网采集台</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowPortalNav(true)}
                  className="bm-btn bm-btn-secondary"
                >
                  <Compass size={14} />
                  <span>展开 16 大官网直达</span>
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
                      <div style={{ flex: '1 1 420px', minWidth: 0 }}>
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
                          {item.relevance_score > 0 && (
                            <span
                              className={`bm-badge ${item.relevance_score >= 0.6 ? 'bm-badge-success' : 'bm-badge-primary'}`}
                              style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                            >
                              <Sparkles size={11} /> AI 匹配 {(item.relevance_score * 100).toFixed(0)}%
                            </span>
                          )}
                          {item.biz_net && (
                            <span className="bm-badge bm-badge-neutral">{item.biz_net}</span>
                          )}
                          {item.area && (
                            <span className="bm-badge bm-badge-neutral" style={{ background: 'var(--color-surface)' }}>
                              <MapPin size={11} /> {item.area}
                            </span>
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
                          flexDirection: 'column',
                          gap: '6px',
                          alignItems: 'flex-end',
                          flexShrink: 0,
                        }}
                      >
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                          <button
                            type="button"
                            onClick={() => void openNoticeDrawer(item)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                          >
                            <Eye size={13} />
                            <span>结构化详情</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleConvertToProject(item, true)}
                            disabled={isConverting}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                          >
                            {isConverting ? (
                              <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                            ) : (
                              <FolderPlus size={13} />
                            )}
                            <span>{isConverting ? '立项中...' : '一键立项解读'}</span>
                          </button>
                        </div>

                        <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                          {isPublicExternalUrl(item.url) && (
                            <button
                              type="button"
                              onClick={() => openExternalUrl(item.url)}
                              className="bm-btn bm-btn-ghost bm-btn-sm"
                            >
                              <ExternalLink size={12} />
                              <span>查看原文</span>
                            </button>
                          )}

                          {isConfirmDelete ? (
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', fontVariantNumeric: 'tabular-nums' }}>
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

  // ========== Tab 2: 六张网采集台 ==========
  const renderCrawlerTab = () => {
    const nets = catalog?.nets || [];
    const sources = catalog?.sources || [];
    const visibleNets =
      crawlerNetFilter === 'all' ? nets : nets.filter((n) => n.id === crawlerNetFilter);
    const currentNetLabel =
      crawlerNetFilter === 'all'
        ? `全部 ${sources.length} 个源头`
        : netMap.get(crawlerNetFilter) || '所选领域';
    const isBusy = Boolean(crawlingTarget);

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* 顶部定向采集控制面板 */}
        <div className="bm-card bm-card-pad">
          <div className="bm-card-header" style={{ alignItems: 'flex-start', marginBottom: '16px' }}>
            <div>
              <h3 className="bm-section-title">
                <Globe size={16} color="var(--color-primary)" />
                <span>六张网定向采集参数配置</span>
              </h3>
              <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                配置回溯时间窗口、关键词漏斗与限流节奏，点击单源或整网立即直采并自动完成 6 级结构化提取
              </p>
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
                  <span>重置全部熔断 ({openBreakerCount})</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleDirectCrawlNet(crawlerNetFilter, currentNetLabel)}
                disabled={isBusy || sources.length === 0}
                className="bm-btn bm-btn-primary"
              >
                {crawlingTarget === `net:${crawlerNetFilter}` ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Zap size={14} />
                )}
                <span>
                  {crawlingTarget === `net:${crawlerNetFilter}`
                    ? '正在批量采集...'
                    : `开始批量采集（${currentNetLabel}）`}
                </span>
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(186px, 1fr))',
              gap: '12px',
              marginBottom: '14px',
            }}
          >
            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                采集时间范围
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
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                站内 / 过滤关键词（可选）
              </label>
              <input
                type="text"
                value={crawlKeywords}
                onChange={(e) => setCrawlKeywords(e.target.value)}
                placeholder="如：智慧电网, 算力中心"
                className="bm-input"
              />
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                必含关键词（可选）
              </label>
              <input
                type="text"
                value={crawlMustContain}
                onChange={(e) => setCrawlMustContain(e.target.value)}
                placeholder="逗号分隔，全部满足"
                className="bm-input"
              />
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                排除关键词（可选）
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
                单栏目最大翻页数
              </label>
              <select
                value={crawlMaxPages}
                onChange={(e) => setCrawlMaxPages(Number(e.target.value))}
                className="bm-select"
              >
                {[1, 2, 3, 4, 5].map((p) => (
                  <option key={p} value={p}>
                    最多 {p} 页
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                采集节奏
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

          {/* 严格关键词入库开关 */}
          <div
            style={{
              marginBottom: '14px',
              padding: '10px 14px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-surface-subtle)',
              border: '1px solid var(--color-border)',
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
                checked={crawlStrictFilter}
                onChange={(e) => setCrawlStrictFilter(e.target.checked)}
              />
              <span>仅入库命中关键词的公告</span>
            </label>
            <span className="bm-section-meta">
              默认不勾选：将抓到的全部最新公告入库并置顶关键词命中项，避免非搜索型门户整批过滤为空
            </span>
          </div>

          {/* 领域切换分段栏 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span className="bm-section-meta" style={{ fontWeight: 600 }}>
              业务网范围
            </span>
            <div className="bm-segmented" role="tablist" aria-label="按业务网筛选采集源" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                role="tab"
                aria-selected={crawlerNetFilter === 'all'}
                onClick={() => setCrawlerNetFilter('all')}
                className={`bm-segmented-item${crawlerNetFilter === 'all' ? ' is-active' : ''}`}
              >
                <span>全部</span>
                <span className="bm-tab-count">{sources.length}</span>
              </button>
              {nets.map((net) => {
                const active = crawlerNetFilter === net.id;
                return (
                  <button
                    key={net.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setCrawlerNetFilter(net.id)}
                    className={`bm-segmented-item${active ? ' is-active' : ''}`}
                  >
                    <span>{net.name}</span>
                    <span className="bm-tab-count">{net.source_count}</span>
                  </button>
                );
              })}
            </div>
          </div>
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
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <Loader2
                    size={16}
                    color="var(--color-primary)"
                    style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }}
                  />
                  <span className="bm-section-title">
                    正在跨站并发采集：{crawlProgress.targetLabel}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span
                    className="bm-badge bm-badge-primary"
                    style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                  >
                    已完成 {crawlProgress.completedSources} / {crawlProgress.totalSources} 个源头
                  </span>
                  <button
                    type="button"
                    onClick={handleCancelCrawlWait}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <X size={12} />
                    <span>取消等待</span>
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

              {/* 各源头实时完成状态胶囊 */}
              {crawlProgress.items.length > 0 ? (
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '6px',
                    maxHeight: '132px',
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
                <div className="bm-section-meta">正在调度并发抓取通道，首个源头响应后将实时展示完成状态...</div>
              )}
            </div>
          );
        })()}

        {/* 采集战报与即时结果预览 */}
        {crawlReport && (() => {
          const reportResults = crawlReport.data.results || [];
          const previewResults = reportResults.slice(0, 15);
          const duplicatesSkipped = crawlReport.data.duplicates_skipped ?? 0;
          const isAllDedupFallback = previewResults.length === 0 && duplicatesSkipped > 0;
          const displayResults = isAllDedupFallback ? notices.slice(0, 15) : previewResults;
          const manualPortals = crawlReport.data.manual_portal_sites || [];
          const blockedSites = crawlReport.data.blocked_sites || [];
          const errorSites = crawlReport.data.errors || [];
          const kwMatchedCount =
            crawlReport.data.keyword_matched_count ?? crawlReport.data.after_filter ?? reportResults.length;
          const showNoKeywordHitInfo =
            Boolean(crawlReport.usedKeywords) && kwMatchedCount === 0 && reportResults.length > 0;
          const savedCount = crawlReport.data.saved_count ?? 0;

          const renderSiteNoticeRows = (
            items: DirectCrawlSiteNotice[],
            kind: 'manual' | 'blocked' | 'error',
          ) => {
            if (items.length === 0) return null;
            const cfg =
              kind === 'manual'
                ? {
                    calloutClass: 'bm-callout bm-callout-info',
                    icon: <Compass size={15} style={{ flexShrink: 0, marginTop: '2px' }} />,
                    title: '前端动态渲染平台（支持点开官网浏览器查看，复制正文即可导入）',
                  }
                : kind === 'blocked'
                  ? {
                      calloutClass: 'bm-callout bm-callout-warning',
                      icon: <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: '2px' }} />,
                      title: '验证码 / WAF 安全防护平台（已主动合规跳过，可点开官网查看）',
                    }
                  : {
                      calloutClass: 'bm-callout bm-callout-danger',
                      icon: <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />,
                      title: '部分源头网络波动或改版提醒（可点击右侧直达官网浏览）',
                    };

            return (
              <div
                className={cfg.calloutClass}
                style={{ marginTop: '10px', flexDirection: 'column', gap: '8px' }}
              >
                <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12.5px' }}>
                  {cfg.icon}
                  <span>{cfg.title}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' }}>
                  {items.map((entry, idx) => {
                    const homeUrl = resolveSiteHomeUrl(entry);
                    const msg = entry.reason || entry.error || '';
                    return (
                      <div
                        key={`${kind}-${entry.source_id || idx}`}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                          padding: '8px 10px',
                          borderRadius: 'var(--radius-sm)',
                          background: 'var(--color-surface)',
                          border: '1px solid var(--color-border)',
                          color: 'var(--color-text-body)',
                          fontSize: '12.5px',
                        }}
                      >
                        <div style={{ flex: 1, minWidth: '220px', lineHeight: 1.5 }}>
                          <strong style={{ color: 'var(--color-text)' }}>
                            {entry.site || entry.source_id || '目标站点'}
                          </strong>
                          {msg ? `：${msg}` : ''}
                        </div>
                        <div style={{ display: 'flex', gap: '6px', flexShrink: 0, flexWrap: 'wrap' }}>
                          {homeUrl && (
                            <button
                              type="button"
                              onClick={() => openExternalUrl(homeUrl)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              <span>打开官网</span>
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
              </div>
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
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <CheckCircle2 size={17} color="var(--color-primary)" />
                    <span className="bm-section-title">采集战报：{crawlReport.targetLabel}</span>
                    {crawlReport.data.crawled_at && (
                      <span className="bm-section-meta" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {new Date(crawlReport.data.crawled_at).toLocaleTimeString()}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={handleJumpToNoticesResetAll}
                      className="bm-btn bm-btn-soft bm-btn-sm"
                    >
                      <span>去标讯搜索库查看全部</span>
                      <ArrowRight size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setCrawlReport(null)}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      title="关闭战报"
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
                    <span className="bm-kpi-label">跨平台 MD5 去重跳过</span>
                    <div className="bm-kpi-value" style={{ color: 'var(--color-text-secondary)' }}>
                      {duplicatesSkipped}
                    </div>
                  </div>
                </div>

                {isAllDedupFallback && (
                  <div className="bm-callout bm-callout-success" style={{ marginTop: '12px', alignItems: 'center' }}>
                    <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                    <span>
                      本次扫描到的 {duplicatesSkipped} 条最新公告均已在「标讯搜索库」中（已自动跳过重复入库），下方直接为您展示库内最新标讯：
                    </span>
                  </div>
                )}

                {showNoKeywordHitInfo && (
                  <div className="bm-callout bm-callout-info" style={{ marginTop: '12px' }}>
                    <span>
                      本次抓到的最新公告暂未直接命中「{crawlReport.usedKeywords}」，系统已为您保留并入库全部 {reportResults.length} 条最新公告供浏览排查；如只想保留命中项，可勾选上方“仅入库命中关键词的公告”。
                    </span>
                  </div>
                )}

                {renderSiteNoticeRows(manualPortals, 'manual')}
                {renderSiteNoticeRows(blockedSites, 'blocked')}
                {renderSiteNoticeRows(errorSites, 'error')}
              </div>

              {/* 采集战报下方直接预览本次采集结果 */}
              {displayResults.length > 0 && (
                <div className="bm-card bm-card-pad">
                  <div
                    className="bm-card-header"
                    style={{
                      paddingBottom: '12px',
                      borderBottom: '1px solid var(--color-border)',
                    }}
                  >
                    <div>
                      <h4 className="bm-section-title">
                        {isAllDedupFallback
                          ? `库内已有最新标讯（展示前 ${displayResults.length} 条 / 共 ${noticesTotal} 条）`
                          : `本次采集到的标讯（展示前 ${previewResults.length} 条 / 共 ${reportResults.length} 条）`}
                      </h4>
                      <div className="bm-section-meta" style={{ marginTop: '2px' }}>
                        无需切页，可直接点击标题查看结构化详情、一键立项解读或打开原网页
                      </div>
                    </div>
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
                            {item.id && (
                              <button
                                type="button"
                                onClick={() => void handleConvertToProject(item, true)}
                                disabled={isConverting}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                              >
                                {isConverting ? (
                                  <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                                ) : (
                                  <FolderPlus size={12} />
                                )}
                                <span>一键立项解读</span>
                              </button>
                            )}
                            {isPublicExternalUrl(item.url) && (
                              <button
                                type="button"
                                onClick={() => openExternalUrl(item.url)}
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                              >
                                <span>原网页</span>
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

        {/* 按六张网分组展示 16 个内置招投标源头卡片 */}
        {catalogLoading && !catalog ? (
          <div className="bm-card bm-empty" style={{ padding: '48px 20px' }}>
            <Loader2 size={24} color="var(--color-primary)" style={{ animation: 'spin 1s linear infinite', marginBottom: '10px' }} />
            <div style={{ fontSize: '13px' }}>正在加载六张网 16 源头目录...</div>
          </div>
        ) : (
          visibleNets.map((net) => {
            const netSources = sources.filter((s) => s.net_id === net.id);
            if (netSources.length === 0) return null;
            return (
              <div key={net.id} className="bm-card bm-card-pad">
                <div className="bm-card-header" style={{ marginBottom: '14px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <h4 className="bm-section-title">{net.name}</h4>
                      <span className="bm-badge bm-badge-neutral">{netSources.length} 个源头</span>
                    </div>
                    <div className="bm-section-meta" style={{ marginTop: '3px' }}>
                      {net.summary}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDirectCrawlNet(net.id, net.name)}
                    disabled={isBusy}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    {crawlingTarget === `net:${net.id}` ? (
                      <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Play size={13} />
                    )}
                    <span>采集本网全部源</span>
                  </button>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))',
                    gap: '12px',
                  }}
                >
                  {netSources.map((src) => {
                    const breakerOpen = Boolean(src.breaker?.circuit_open);
                    const isCrawlingThis = crawlingTarget === src.id;
                    const isHybrid = src.engine_mode === 'hybrid';
                    return (
                      <div
                        key={src.id}
                        className="bm-card"
                        style={{
                          padding: '15px 16px',
                          boxShadow: 'none',
                          borderColor: breakerOpen ? 'var(--color-danger-border)' : 'var(--color-border)',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: '12px',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                            <div style={{ fontWeight: 600, fontSize: '14px', color: 'var(--color-text)', lineHeight: 1.4 }}>
                              {src.name}
                            </div>
                            <span
                              className={`bm-badge ${isHybrid ? 'bm-badge-primary' : 'bm-badge-success'}`}
                              style={{ flexShrink: 0 }}
                            >
                              {isHybrid ? '混合动态' : 'HTTP 直采'}
                            </span>
                          </div>

                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                            <span className="bm-badge bm-badge-neutral">{src.industry}</span>
                            <span className="bm-badge bm-badge-neutral" style={{ background: 'var(--color-surface)' }}>
                              {src.channels.length} 个栏目
                            </span>
                            {src.supports_keyword_search && (
                              <span className="bm-badge bm-badge-primary">支持站内直搜</span>
                            )}
                          </div>

                          <div
                            style={{
                              marginTop: '9px',
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              lineHeight: 1.55,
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
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', width: '100%' }}>
                                <span style={{ fontWeight: 600 }}>
                                  熔断冷却中（失败 {src.breaker?.failures} 次，至 {formatOpenUntil(src.breaker?.open_until)}）
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void handleResetBreaker(src.id)}
                                  disabled={resettingBreakerId === src.id}
                                  className="bm-btn bm-btn-danger bm-btn-sm"
                                  style={{ height: '24px', padding: '0 8px' }}
                                >
                                  {resettingBreakerId === src.id ? '重置中...' : '重置熔断'}
                                </button>
                              </div>
                              {src.breaker?.last_error && (
                                <div style={{ opacity: 0.9, wordBreak: 'break-word' }}>
                                  原因：{src.breaker.last_error}
                                </div>
                              )}
                            </div>
                          )}

                          {!breakerOpen && isHybrid && catalog?.browser && !catalog.browser.available && (
                            <div
                              className="bm-callout bm-callout-warning"
                              style={{ marginTop: '10px', padding: '7px 10px', fontSize: '12px' }}
                            >
                              <span>该源支持动态渲染，当前未检测到本地浏览器驱动，将仅尝试 HTTP 直采。</span>
                            </div>
                          )}
                        </div>

                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '8px',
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
                            <span>{isCrawlingThis ? '采集中...' : '立即采集此源'}</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    );
  };

  // ========== Tab 3: 今日热点/商机 ==========
  const renderTodayHotTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 3 张纯白人因 KPI 指标卡（点击联动切换分类） */}
      <div className="bm-kpi-grid bm-kpi-grid-3">
        <button
          type="button"
          onClick={() => setHotCategory(hotCategory === 'hot' ? 'all' : 'hot')}
          className={`bm-kpi-card is-interactive bm-kpi-accent-danger${hotCategory === 'hot' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">今日热点</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-danger-light)', color: 'var(--color-danger)' }}>
              <Flame size={15} />
            </span>
          </div>
          <div
            className="bm-kpi-value"
            style={{ color: hotStats.hot_count > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}
          >
            {hotStats.hot_count}
          </div>
          <div className="bm-kpi-meta">紧急与重点关注招投标信息</div>
        </button>

        <button
          type="button"
          onClick={() => setHotCategory(hotCategory === 'business' ? 'all' : 'business')}
          className={`bm-kpi-card is-interactive bm-kpi-accent-primary${hotCategory === 'business' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">今日商机</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}>
              <Briefcase size={15} />
            </span>
          </div>
          <div
            className="bm-kpi-value"
            style={{ color: hotStats.business_count > 0 ? 'var(--color-primary)' : 'var(--color-text)' }}
          >
            {hotStats.business_count}
          </div>
          <div className="bm-kpi-meta">招标、采购与中标商机线索</div>
        </button>

        <button
          type="button"
          onClick={() => setHotCategory('all')}
          className={`bm-kpi-card is-interactive bm-kpi-accent-success${hotCategory === 'all' ? ' is-active' : ''}`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">今日总计</span>
            <span className="bm-kpi-icon" style={{ background: 'var(--color-success-light)', color: 'var(--color-success)' }}>
              <Newspaper size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{hotStats.total}</div>
          <div className="bm-kpi-meta">{hotStats.date || getTodayIso()} 采集总量</div>
        </button>
      </div>

      {/* 列表容器与操作栏 */}
      <div className="bm-card bm-card-pad">
        <div
          className="bm-toolbar"
          style={{
            marginBottom: '14px',
            paddingBottom: '12px',
            borderBottom: '1px solid var(--color-border)',
          }}
        >
          <div className="bm-segmented" role="tablist" aria-label="今日热点分类筛选">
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

          <button
            type="button"
            onClick={handleRefreshHot}
            disabled={hotRefreshing}
            className="bm-btn bm-btn-primary bm-btn-sm"
          >
            {hotRefreshing ? (
              <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Zap size={13} />
            )}
            <span>{hotRefreshing ? '刷新中...' : '立即刷新'}</span>
          </button>
        </div>

        {hotLoading ? (
          <div className="bm-empty" style={{ padding: '44px 20px' }}>
            <Loader2 size={24} color="var(--color-primary)" style={{ animation: 'spin 1s linear infinite', marginBottom: '10px' }} />
            <div style={{ fontSize: '13px' }}>正在加载今日热点与商机...</div>
          </div>
        ) : hotItems.length === 0 ? (
          <div className="bm-empty" style={{ padding: '52px 20px' }}>
            <TrendingUp size={36} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              今日暂无热点数据
            </div>
            <div style={{ fontSize: '13px' }}>
              点击右上角「立即刷新」从监控任务同步最新招标信息，或前往「六张网采集台」定向抓取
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
                    <div style={{ flex: '1 1 420px', minWidth: 0 }}>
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
                          <span className="bm-badge bm-badge-neutral" style={{ background: 'var(--color-surface)' }}>
                            <MapPin size={11} /> {item.area}
                          </span>
                        )}
                        {item.biz_net && (
                          <span className="bm-badge bm-badge-neutral">{item.biz_net}</span>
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
                          <span style={{ color: 'var(--color-success)' }}>关键词分：{item.keyword_score.toFixed(1)}</span>
                        )}
                        {item.relevance_score > 0 && (
                          <span style={{ color: 'var(--color-text-secondary)' }}>
                            AI 相关性：{(item.relevance_score * 100).toFixed(0)}%
                          </span>
                        )}
                      </div>
                    </div>

                    <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '10px' }}>
                      <div style={{ textAlign: 'right' }}>
                        <div
                          style={{
                            fontSize: '20px',
                            fontWeight: 700,
                            color: getHotScoreColor(item.hot_score || 0),
                            lineHeight: 1.1,
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {(item.hot_score || 0).toFixed(1)}
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                          热度评分
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <button
                          type="button"
                          onClick={() => void openNoticeDrawer(item)}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <Eye size={12} />
                          <span>详情</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleConvertToProject(item, true)}
                          disabled={isConverting}
                          className="bm-btn bm-btn-soft bm-btn-sm"
                        >
                          {isConverting ? (
                            <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                          ) : (
                            <FolderPlus size={12} />
                          )}
                          <span>一键立项解读</span>
                        </button>
                        {isPublicExternalUrl(item.url) && (
                          <button
                            type="button"
                            onClick={() => openExternalUrl(item.url)}
                            title="在系统默认浏览器打开原文"
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          >
                            <ExternalLink size={13} />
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
  const renderTasksTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 企业画像配置卡片（用于 AI 语义过滤） */}
      <div className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '10px' }}>
          <h3 className="bm-section-title">
            <Sparkles size={15} color="var(--color-primary)" />
            <span>企业画像描述（用于监控任务「AI 语义过滤」）</span>
          </h3>
          <label
            style={{
              fontSize: '12.5px',
              color: 'var(--color-text-secondary)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <span>相关性阈值</span>
            <select
              value={semanticThreshold}
              onChange={(e) => setSemanticThreshold(Number(e.target.value))}
              className="bm-select bm-select-sm"
              style={{ width: 'auto' }}
            >
              <option value={0.5}>50%（宽泛）</option>
              <option value={0.6}>60%（推荐）</option>
              <option value={0.7}>70%（精准）</option>
              <option value={0.8}>80%（严格）</option>
            </select>
          </label>
        </div>
        <textarea
          rows={2}
          value={companyProfile}
          onChange={(e) => setCompanyProfile(e.target.value)}
          placeholder="填写企业主营产品/服务、行业资质、优势区域及预算偏好（例如：具备电子与智能化一级资质，主营华东及华南地区智慧园区、数据中心算力建设与电力物联网项目，偏好预算 200 万以上项目）"
          className="bm-textarea"
          style={{ minHeight: '64px' }}
        />
      </div>

      {/* 监控任务列表与新建面板 */}
      <div className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '16px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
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
                      : '内置免 Redis 定时巡检引擎状态'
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
                      ? `内置自动巡检运行中（${schedulerStatus.active_tasks_count} 个活跃）`
                      : '内置自动巡检未启动'}
                  </span>
                </span>
              )}
            </div>
            <p className="bm-section-meta" style={{ marginTop: '3px' }}>
              配置多源关键词漏斗与群机器人 Webhook，内置调度器自动周期巡检并触发桌面通知推送
            </p>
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
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginBottom: '12px' }}>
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
                  包含关键词（逗号分隔，命中任意即匹配）*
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
                  必含关键词（可选，须全部包含）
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
                  排除关键词（可选，命中即剔除）
                </label>
                <input
                  type="text"
                  value={newTaskExclude}
                  onChange={(e) => setNewTaskExclude(e.target.value)}
                  placeholder="如：流标, 废标, 已结束"
                  className="bm-input"
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '12px', marginBottom: '14px' }}>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  采集回溯范围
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
                  单栏目最大翻页数
                </label>
                <select
                  value={newTaskMaxPages}
                  onChange={(e) => setNewTaskMaxPages(Number(e.target.value))}
                  className="bm-select"
                >
                  {[1, 2, 3, 4, 5].map((p) => (
                    <option key={p} value={p}>
                      最多 {p} 页
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  巡检间隔（分钟）
                </label>
                <input
                  type="number"
                  min={15}
                  max={1440}
                  value={newTaskInterval}
                  onChange={(e) => setNewTaskInterval(Math.max(15, Number(e.target.value) || 60))}
                  className="bm-input"
                />
              </div>
            </div>

            {/* 点选六张网 */}
            <div style={{ marginBottom: '12px' }}>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '6px' }}>
                按「六张网」快捷选择监控领域（可多选，不选则按下方源头或默认高可用源执行）
              </label>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {(catalog?.nets || []).map((net) => {
                  const selected = newTaskNets.includes(net.id);
                  return (
                    <button
                      type="button"
                      key={net.id}
                      onClick={() => toggleNewTaskNet(net.id)}
                      className={`bm-btn bm-btn-sm ${selected ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                    >
                      {selected ? <Check size={12} /> : <Plus size={12} />}
                      <span>{net.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 勾选 16 个内置采集源头 */}
            <div style={{ marginBottom: '12px' }}>
              <label className="bm-label" style={{ fontSize: '12px', marginBottom: '6px' }}>
                精准勾选内置采集源头（已选 {newTaskSources.length} / {catalog?.sources.length || 0}）
              </label>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(215px, 1fr))',
                  gap: '6px',
                  maxHeight: '165px',
                  overflowY: 'auto',
                  padding: '10px',
                  background: 'var(--color-surface)',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-md)',
                }}
              >
                {(catalog?.sources || []).map((src) => {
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
                        title={`${src.name} (${src.net_name})`}
                      >
                        {src.name}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* 附加自定义网址与群机器人 Webhook */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '12px', marginBottom: '16px' }}>
              <div>
                <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                  附加自定义监控网址（逗号分隔，可选）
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
                  群机器人 Webhook（支持飞书 / 企业微信 / 钉钉群机器人自动推送）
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
          <div className="bm-empty" style={{ padding: '40px 20px' }}>
            <Bell size={34} color="var(--color-border-strong)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '4px' }}>
              暂无定时监控任务
            </div>
            <div style={{ fontSize: '13px' }}>点击右上角「新建监控任务」配置自动化采集与商机提醒</div>
          </div>
        ) : (
          <div className="bm-table-wrap">
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ minWidth: '180px' }}>任务名称与状态</th>
                  <th style={{ minWidth: '220px' }}>关键词漏斗规则</th>
                  <th style={{ minWidth: '210px' }}>采集范围与周期</th>
                  <th style={{ textAlign: 'right', width: '310px' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => {
                  const isRunning = runningTaskId === task.id;
                  const taskNetNames = (task.biz_nets || []).map((nid) => netMap.get(nid) || nid);
                  const taskSiteNames = (task.sites || []).map((sid) => sourceMap.get(sid)?.name || sid);
                  return (
                    <tr key={task.id} style={{ opacity: task.enabled ? 1 : 0.65 }}>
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
                      </td>

                      <td>
                        <div style={{ fontSize: '12.5px', color: 'var(--color-text-body)', lineHeight: 1.55 }}>
                          <div>关键词：{task.keywords || '（全部）'}</div>
                          {task.must_contain_keywords && (
                            <div style={{ color: 'var(--color-success)' }}>
                              必含：{task.must_contain_keywords}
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
                            回溯 {task.lookback_hours ?? 72}h · {task.max_pages ?? 2} 页 · 每 {task.interval_minutes ?? 60} 分钟
                          </div>
                          {taskNetNames.length > 0 && (
                            <div>业务网：{taskNetNames.join('、')}</div>
                          )}
                          {taskSiteNames.length > 0 && (
                            <div>
                              指定源：{taskSiteNames.slice(0, 3).join('、')}
                              {taskSiteNames.length > 3 ? ` 等 ${taskSiteNames.length} 个` : ''}
                            </div>
                          )}
                          {task.last_run_at && (
                            <div style={{ color: 'var(--color-text-muted)' }}>
                              上次运行：{new Date(task.last_run_at).toLocaleString()}
                            </div>
                          )}
                        </div>
                      </td>

                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={() => void handleRunTask(task)}
                            disabled={Boolean(runningTaskId)}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                          >
                            {isRunning ? (
                              <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                            ) : (
                              <Play size={12} />
                            )}
                            <span>{isRunning ? taskActionLabel || '运行中' : '立即爬取'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleSemanticFilter(task)}
                            disabled={Boolean(runningTaskId)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                          >
                            <Filter size={12} />
                            <span>AI过滤</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleViewTaskResults(task)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                          >
                            <span>结果</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleToggleTask(task)}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                          >
                            {task.enabled ? '暂停' : '启用'}
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleRemoveTask(task.id)}
                            title="删除任务"
                            className="bm-btn bm-btn-danger bm-btn-sm bm-btn-icon"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 任务执行 / AI 过滤结果预览区 */}
      {taskPreviewTitle && (
        <div className="bm-card bm-card-pad">
          <div
            className="bm-card-header"
            style={{
              paddingBottom: '12px',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            <h4 className="bm-section-title">{taskPreviewTitle}</h4>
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
                  setTaskPreviewItems([]);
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
                    <div style={{ flex: '1 1 340px', minWidth: 0 }}>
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
                    <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                      <button
                        type="button"
                        onClick={() => void openNoticeDrawer(item)}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        详情
                      </button>
                      {item.id && (
                        <button
                          type="button"
                          onClick={() => void handleConvertToProject(item, true)}
                          disabled={convertingId === item.id}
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
    </div>
  );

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
        onClick={() => setDrawerOpen(false)}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            width: 'min(800px, 94vw)',
            height: '100vh',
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
              padding: '18px 24px 16px',
              borderBottom: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                {drawerNotice.biz_net && (
                  <span className="bm-badge bm-badge-primary">{drawerNotice.biz_net}</span>
                )}
                {renderNoticeTypeBadge(drawerNotice.notice_type)}
                {drawerNotice.area && (
                  <span className="bm-badge bm-badge-neutral" style={{ background: 'var(--color-surface)' }}>
                    <MapPin size={11} /> {drawerNotice.area}
                  </span>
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
                onClick={() => setDrawerOpen(false)}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                title="关闭抽屉"
              >
                <X size={16} />
              </button>
            </div>

            <h3
              style={{
                fontSize: '17px',
                fontWeight: 700,
                color: 'var(--color-text)',
                lineHeight: 1.45,
                marginTop: '10px',
                marginBottom: 0,
              }}
            >
              {drawerNotice.title}
            </h3>

            {drawerNotice.content_id && (
              <div
                style={{
                  marginTop: '8px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                  flexWrap: 'wrap',
                }}
              >
                <Hash size={12} />
                <span>MD5 指纹：</span>
                <code
                  style={{
                    background: 'var(--color-surface)',
                    padding: '2px 7px',
                    borderRadius: 'var(--radius-sm)',
                    border: '1px solid var(--color-border)',
                    fontFamily: 'var(--font-mono)',
                    fontSize: '11.5px',
                    color: 'var(--color-text-body)',
                  }}
                >
                  {drawerNotice.content_id}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyFingerprint(drawerNotice.content_id)}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                  style={{ height: '24px', padding: '0 6px', color: copiedFingerprint ? 'var(--color-success)' : undefined }}
                >
                  {copiedFingerprint ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedFingerprint ? '已复制' : '复制'}</span>
                </button>
              </div>
            )}
          </div>

          {/* 抽屉滚动内容区 */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
            {drawerLoading && (
              <div className="bm-callout bm-callout-info" style={{ alignItems: 'center' }}>
                <Loader2 size={15} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
                <span>正在加载完整清洗正文与结构化元数据...</span>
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
                  人工修正结构化字段
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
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
                  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                  gap: '10px 18px',
                  padding: '14px 16px',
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
                  <span style={{ color: 'var(--color-text-secondary)' }}>所属六张网：</span>
                  <span style={{ color: 'var(--color-text)' }}>{drawerNotice.biz_net || '—'}</span>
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
                      <span>打开原公告</span>
                      <ExternalLink size={12} />
                    </button>
                  ) : (
                    <span style={{ color: 'var(--color-text-muted)' }}>网页粘贴导入（无原网页链接）</span>
                  )}
                </div>
              </div>
            </section>

            {/* 分区 2：商务核心要素（6 级漏斗提取） */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <Briefcase size={15} color="var(--color-warning)" />
                <span>商务核心要素（6 级漏斗提取）</span>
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
                      {drawerNotice.budget_label ? `（命中级别：${drawerNotice.budget_label}）` : ''}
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

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px 18px', fontSize: '13px' }}>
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
                <span>防错配联系人列表（50 字符邻近窗口配对）</span>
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
                          <span key={`name-${idx}`} className="bm-badge bm-badge-primary">
                            {name}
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

            {/* 分区 5：清洗后公告正文（14px / 1.72 舒适阅读行高） */}
            <section>
              <div className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                <FileText size={15} color="var(--color-text-secondary)" />
                <span>清洗后公告正文</span>
              </div>
              <div
                className="bm-card"
                style={{ padding: '18px 20px', boxShadow: 'none' }}
              >
                {renderCleanedNoticeContent(drawerNotice.content || drawerNotice.brief_text || '')}
              </div>
            </section>
          </div>

          {/* 抽屉底部操作栏（唯一主按钮原则） */}
          <div
            style={{
              padding: '14px 24px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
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

            <button
              type="button"
              onClick={() => void handleConvertToProject(drawerNotice, downloadAnnexOnConvert)}
              disabled={isConverting || !drawerNotice.id}
              className="bm-btn bm-btn-primary"
            >
              {isConverting ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <FolderPlus size={14} />
              )}
              <span>{isConverting ? '正在立项并解析...' : '转为投标项目并进入招标解读'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  // ========== 粘贴网页公告导入弹窗 ==========
  const renderManualModal = () => {
    if (!manualModalOpen) return null;
    const selectedSourceSpec = manualSourceId !== 'custom' ? sourceMap.get(manualSourceId) : undefined;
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
          padding: '16px',
        }}
        onClick={() => setManualModalOpen(false)}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="bm-popover"
          style={{
            width: 'min(660px, 95vw)',
            maxHeight: '90vh',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          {/* 弹窗固定头部 */}
          <div
            style={{
              padding: '18px 22px 14px',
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
                <ClipboardPaste size={17} color="var(--color-primary)" />
                <span>粘贴网页公告导入</span>
              </h3>
              <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                复制任意招投标网页公告直接粘贴，系统自动解析关键商务字段并入库，立即进入投标解读
              </p>
            </div>
            <button
              type="button"
              onClick={() => setManualModalOpen(false)}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              title="关闭"
            >
              <X size={16} />
            </button>
          </div>

          {/* 弹窗滚动表单区 */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* 三步使用提示 */}
            <div className="bm-callout bm-callout-info" style={{ flexDirection: 'column', gap: '4px', fontSize: '12.5px' }}>
              <div>
                <strong>1.</strong> 遇到需验证码或动态网页，可点击「打开官网」在浏览器中打开原公告
              </div>
              <div>
                <strong>2.</strong> 复制网页上的公告标题与正文粘贴到下方（原文链接为选填项）
              </div>
              <div>
                <strong>3.</strong> 系统自动提取预算、截止时间、采购人与联系人电话并入库，随后可一键转投标项目
              </div>
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12.5px' }}>
                公告标题（推荐填写；留空将自动取正文首行）
              </label>
              <input
                type="text"
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="例如：XX 省电力公司 2026 年数字化变电站改造公开招标公告"
                className="bm-input"
              />
            </div>

            <div>
              <label className="bm-label" style={{ fontSize: '12.5px' }}>
                公告正文内容（推荐直接 Ctrl+A / Ctrl+C 复制粘贴网页正文）
              </label>
              <textarea
                rows={7}
                value={manualContent}
                onChange={(e) => setManualContent(e.target.value)}
                placeholder="粘贴招标公告全文（系统将自动提取预算金额/最高限价、采购人、代理机构、投标截止时间、项目联系人及电话）..."
                className="bm-textarea"
                style={{ minHeight: '150px' }}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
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
                      {s.name}（{s.net_name}）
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
                原文链接（选填，不填也可直接导入）
              </label>
              <input
                type="url"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="选填：https://...（粘贴浏览器地址栏链接，留空不影响导入）"
                className="bm-input"
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: manualSourceId === 'custom' ? '1fr 1fr' : '1fr', gap: '12px' }}>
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
                  项目编号（选填，正文含编号时可自动提取）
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
              padding: '14px 22px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '8px',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={() => setManualModalOpen(false)}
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
              <span>{manualSubmitting ? '提取入库中...' : '导入并自动结构化提取'}</span>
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
          <h2 className="bm-page-title">招投标标讯与六张网采集中心</h2>
          <p className="bm-page-subtitle">
            六张网多源深网采集 · 6 级预算与防错配联系人结构化检索 · 今日商机监控 · 一键立项招标解读
          </p>
        </div>

        {catalog && (
          <div className="bm-page-header-actions" style={{ flexWrap: 'wrap' }}>
            <span className="bm-badge bm-badge-neutral" style={{ height: '26px', padding: '0 10px' }}>
              已接入 <strong style={{ color: 'var(--color-text)' }}>{catalog.nets.length}</strong> 张网 /{' '}
              <strong style={{ color: 'var(--color-text)' }}>{catalog.sources.length}</strong> 个源头
            </span>
            <span
              className={`bm-badge ${catalog.browser?.available ? 'bm-badge-success' : 'bm-badge-neutral'}`}
              style={{ height: '26px', padding: '0 10px' }}
            >
              <span
                style={{
                  width: '6px',
                  height: '6px',
                  borderRadius: '50%',
                  background: catalog.browser?.available ? 'var(--color-success)' : 'var(--color-text-muted)',
                }}
              />
              <span>{catalog.browser?.available ? '动态渲染引擎就绪' : 'HTTP 直采模式'}</span>
            </span>
          </div>
        )}
      </div>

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

      {error && (
        <div
          className="bm-callout bm-callout-danger"
          style={{ alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <AlertTriangle size={15} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </span>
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
      )}

      {/* 四大核心标签页导航（统一胶囊分段槽） */}
      <div>
        <div className="bm-segmented" role="tablist" aria-label="资讯中心功能模块" style={{ flexWrap: 'wrap' }}>
          {(
            [
              {
                key: 'notices' as NewsTab,
                label: '标讯搜索库',
                count: noticesTotal,
                icon: <Search size={14} />,
              },
              {
                key: 'crawler' as NewsTab,
                label: '六张网采集台',
                count: catalog?.sources.length || 16,
                icon: <Globe size={14} />,
              },
              {
                key: 'today-hot' as NewsTab,
                label: '今日热点/商机',
                count: hotStats.total,
                icon: <TrendingUp size={14} />,
              },
              {
                key: 'tasks' as NewsTab,
                label: '定时监控任务',
                count: tasks.length,
                icon: <Bell size={14} />,
              },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.key;
            return (
              <button
                key={tab.key}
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
            );
          })}
        </div>
      </div>

      {/* 标签内容 */}
      {activeTab === 'notices' && renderNoticesTab()}
      {activeTab === 'crawler' && renderCrawlerTab()}
      {activeTab === 'today-hot' && renderTodayHotTab()}
      {activeTab === 'tasks' && renderTasksTab()}

      {/* 抽屉与弹窗 */}
      {renderDetailDrawer()}
      {renderManualModal()}
    </div>
  );
}
