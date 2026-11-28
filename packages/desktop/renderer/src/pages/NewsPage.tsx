import { useState, useEffect, useCallback, useMemo, type ReactNode } from 'react';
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
  Copy,
  CheckCircle2,
  Layers,
  Sparkles,
  Download,
  ArrowRight,
} from 'lucide-react';
import {
  newsApi,
  projectApi,
  getApiErrorMessage,
  type TenderCatalogResponse,
  type TenderNoticeItem,
  type TenderSourceSpec,
  type DirectCrawlResponse,
  type MonitorTaskItem,
  type UpdateNoticeRequest,
} from '../services/api';
import { useAppStore } from '../stores/appStore';

type NewsTab = 'notices' | 'crawler' | 'today-hot' | 'tasks';
type HotCategory = 'all' | 'hot' | 'business';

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
  data: DirectCrawlResponse;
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
          style={{
            overflowX: 'auto',
            margin: '12px 0',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
          }}
        >
          <table
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: '12px',
              lineHeight: 1.55,
              background: 'var(--color-surface)',
            }}
          >
            <thead>
              <tr style={{ background: '#f8fafc' }}>
                {Array.from({ length: colCount }).map((_, colIdx) => (
                  <th
                    key={colIdx}
                    style={{
                      textAlign: 'left',
                      padding: '8px 10px',
                      fontWeight: 600,
                      color: 'var(--color-text)',
                      borderBottom: '1px solid var(--color-border)',
                      borderRight: colIdx < colCount - 1 ? '1px solid var(--color-border)' : 'none',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {headers[colIdx] || ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIdx) => (
                <tr
                  key={rowIdx}
                  style={{
                    background: rowIdx % 2 === 1 ? '#f8fafc' : 'var(--color-surface)',
                  }}
                >
                  {Array.from({ length: colCount }).map((__, colIdx) => (
                    <td
                      key={colIdx}
                      style={{
                        padding: '7px 10px',
                        color: 'var(--color-text)',
                        borderBottom: rowIdx < rows.length - 1 ? '1px solid var(--color-border)' : 'none',
                        borderRight: colIdx < colCount - 1 ? '1px solid var(--color-border)' : 'none',
                        wordBreak: 'break-word',
                      }}
                    >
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
            fontSize: level <= 2 ? '15px' : '14px',
            fontWeight: 700,
            color: 'var(--color-text)',
            marginTop: '14px',
            marginBottom: '6px',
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
          fontSize: '13px',
          lineHeight: 1.78,
          color: 'var(--color-text)',
          marginBottom: '10px',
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
  const [searchQ, setSearchQ] = useState('');
  const [searchNet, setSearchNet] = useState('');
  const [searchNoticeType, setSearchNoticeType] = useState('');
  const [searchArea, setSearchArea] = useState('');
  const [searchSourceId, setSearchSourceId] = useState('');
  const [searchHasAnnex, setSearchHasAnnex] = useState(false);
  const [searchTaskId, setSearchTaskId] = useState('');
  const [searchPage, setSearchPage] = useState(1);
  const [searchPageSize, setSearchPageSize] = useState(20);
  const [notices, setNotices] = useState<TenderNoticeItem[]>([]);
  const [noticesTotal, setNoticesTotal] = useState(0);
  const [noticesLoading, setNoticesLoading] = useState(false);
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
  const [crawlingTarget, setCrawlingTarget] = useState<string>(''); // '' | 'batch' | source.id
  const [crawlReport, setCrawlReport] = useState<CrawlReportState | null>(null);
  const [resettingBreakerId, setResettingBreakerId] = useState<string>('');

  // ========== Tab 3: 今日热点/商机 ==========
  const [hotItems, setHotItems] = useState<HotItem[]>([]);
  const [hotCategory, setHotCategory] = useState<HotCategory>('all');
  const [hotLoading, setHotLoading] = useState(false);
  const [hotRefreshing, setHotRefreshing] = useState(false);
  const [hotStats, setHotStats] = useState({ total: 0, hot_count: 0, business_count: 0, date: '' });

  // ========== Tab 4: 定时监控任务 ==========
  const [tasks, setTasks] = useState<MonitorTaskItem[]>([]);
  const [showAddTask, setShowAddTask] = useState(false);
  const [newTaskName, setNewTaskName] = useState('');
  const [newTaskKeywords, setNewTaskKeywords] = useState('');
  const [newTaskExclude, setNewTaskExclude] = useState('');
  const [newTaskMustContain, setNewTaskMustContain] = useState('');
  const [newTaskNets, setNewTaskNets] = useState<string[]>([]);
  const [newTaskSources, setNewTaskSources] = useState<string[]>([]);
  const [newTaskCustomSites, setNewTaskCustomSites] = useState('');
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

  const loadNotices = useCallback(
    async (overrides?: {
      q?: string;
      biz_net?: string;
      notice_type?: string;
      area?: string;
      source_id?: string;
      has_annex?: boolean;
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
        const taskVal = overrides?.task_id !== undefined ? overrides.task_id : searchTaskId;
        const pageVal = overrides?.page !== undefined ? overrides.page : searchPage;
        const pageSizeVal = overrides?.page_size !== undefined ? overrides.page_size : searchPageSize;

        const res = await newsApi.searchNotices({
          q: qVal.trim() || undefined,
          biz_net: netVal || undefined,
          notice_type: typeVal || undefined,
          area: areaVal || undefined,
          source_id: srcVal || undefined,
          has_annex: annexVal ? true : undefined,
          task_id: taskVal || undefined,
          page: pageVal,
          page_size: pageSizeVal,
        });
        setNotices(res.data.items || []);
        setNoticesTotal(res.data.total || 0);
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
      searchTaskId,
      searchPage,
      searchPageSize,
    ],
  );

  const loadTasks = useCallback(async () => {
    try {
      const res = await newsApi.listTasks();
      setTasks(res.data.tasks || []);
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
    void loadNotices({ page: 1 });
    // 仅在首次挂载时拉取基础目录、任务与首页标讯
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    setSearchTaskId('');
    setSearchPage(1);
    void loadNotices({
      q: '',
      biz_net: '',
      notice_type: '',
      area: '',
      source_id: '',
      has_annex: false,
      task_id: '',
      page: 1,
    });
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

  // ========== 人工补录公告 ==========
  const handleSubmitManualNotice = async () => {
    if (!manualTitle.trim() || !manualUrl.trim()) {
      setError('请填写公告标题和原文链接');
      return;
    }
    setManualSubmitting(true);
    setError('');
    try {
      const selectedSpec = manualSourceId !== 'custom' ? sourceMap.get(manualSourceId) : undefined;
      const res = await newsApi.createManualNotice({
        title: manualTitle.trim(),
        url: manualUrl.trim(),
        source_id: manualSourceId || 'custom',
        source:
          manualSourceId === 'custom'
            ? manualCustomSource.trim() || '人工补录'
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
        showToast('补录成功！系统已自动完成 6 级正则结构化提取并入库');
      }
      await loadNotices({ page: 1 });
      setSearchPage(1);
      if (res.data?.notice) {
        setDrawerNotice(res.data.notice);
        setIsEditingNotice(false);
        setDrawerOpen(true);
      }
    } catch (e) {
      setError(getApiErrorMessage(e, '人工补录标讯失败'));
    } finally {
      setManualSubmitting(false);
    }
  };

  // ========== 六张网采集台操作 ==========
  const handleDirectCrawlSource = async (source: TenderSourceSpec) => {
    setCrawlingTarget(source.id);
    setError('');
    try {
      const res = await newsApi.directCrawl({
        source_ids: [source.id],
        keywords: crawlKeywords.trim() || undefined,
        must_contain_keywords: crawlMustContain.trim() || undefined,
        exclude_keywords: crawlExclude.trim() || undefined,
        lookback_hours: crawlLookbackHours,
        max_pages: crawlMaxPages,
        pace: crawlPace,
      });
      setCrawlReport({ targetLabel: source.name, data: res.data });
      showToast(`「${source.name}」采集完成，新增入库 ${res.data.saved_count ?? 0} 条`);
      void loadCatalog();
      void loadNotices({ page: 1 });
    } catch (e) {
      setError(getApiErrorMessage(e, `采集「${source.name}」失败`));
    } finally {
      setCrawlingTarget('');
    }
  };

  const handleDirectCrawlNet = async (netId: string, label: string) => {
    setCrawlingTarget(`net:${netId}`);
    setError('');
    try {
      const payload =
        netId === 'all'
          ? {
              source_ids: (catalog?.sources || []).map((s) => s.id),
            }
          : {
              biz_nets: [netId],
            };
      const res = await newsApi.directCrawl({
        ...payload,
        keywords: crawlKeywords.trim() || undefined,
        must_contain_keywords: crawlMustContain.trim() || undefined,
        exclude_keywords: crawlExclude.trim() || undefined,
        lookback_hours: crawlLookbackHours,
        max_pages: crawlMaxPages,
        pace: crawlPace,
      });
      setCrawlReport({ targetLabel: label, data: res.data });
      showToast(`「${label}」批量采集完成，新增入库 ${res.data.saved_count ?? 0} 条`);
      void loadCatalog();
      void loadNotices({ page: 1 });
    } catch (e) {
      setError(getApiErrorMessage(e, `批量采集「${label}」失败`));
    } finally {
      setCrawlingTarget('');
    }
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
      });

      setNewTaskName('');
      setNewTaskKeywords('');
      setNewTaskExclude('');
      setNewTaskMustContain('');
      setNewTaskNets([]);
      setNewTaskSources([]);
      setNewTaskCustomSites('');
      setNewTaskLookback(72);
      setNewTaskMaxPages(2);
      setNewTaskInterval(60);
      setShowAddTask(false);
      showToast('监控任务创建成功');
      await loadTasks();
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
    } catch (e) {
      setError(getApiErrorMessage(e, '删除监控任务失败'));
    }
  };

  const handleToggleTask = async (task: MonitorTaskItem) => {
    setError('');
    try {
      await newsApi.updateTask(task.id, { enabled: !task.enabled });
      await loadTasks();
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
    return (
      <span
        style={{
          padding: '2px 8px',
          borderRadius: '6px',
          fontSize: '11px',
          fontWeight: 600,
          background: st.bg,
          color: st.color,
          border: `1px solid ${st.border}`,
          whiteSpace: 'nowrap',
        }}
      >
        {label}
      </span>
    );
  };

  const getCategoryBadge = (category: string) => {
    if (category === 'hot') {
      return (
        <span
          style={{
            padding: '2px 8px',
            borderRadius: '10px',
            fontSize: '11px',
            background: '#fef2f2',
            color: '#dc2626',
            fontWeight: 600,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '3px',
            whiteSpace: 'nowrap',
          }}
        >
          <Flame size={10} /> 热点
        </span>
      );
    }
    if (category === 'business') {
      return (
        <span
          style={{
            padding: '2px 8px',
            borderRadius: '10px',
            fontSize: '11px',
            background: '#eff6ff',
            color: '#2563eb',
            fontWeight: 600,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '3px',
            whiteSpace: 'nowrap',
          }}
        >
          <Briefcase size={10} /> 商机
        </span>
      );
    }
    return (
      <span
        style={{
          padding: '2px 8px',
          borderRadius: '10px',
          fontSize: '11px',
          background: '#f0fdf4',
          color: '#16a34a',
          fontWeight: 500,
          whiteSpace: 'nowrap',
        }}
      >
        一般
      </span>
    );
  };

  const getHotScoreColor = (score: number) => {
    if (score >= 0.8) return '#dc2626';
    if (score >= 0.6) return '#d97706';
    if (score >= 0.4) return '#2563eb';
    return '#6b7280';
  };

  // ========== Tab 1: 标讯搜索库 ==========
  const renderNoticesTab = () => {
    const activeNetSpec = catalog?.nets.find((n) => n.id === searchNet);
    const filteredSourceOptions = searchNet
      ? (catalog?.sources || []).filter((s) => s.net_id === searchNet)
      : catalog?.sources || [];

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* 顶部六张网快捷领域切换栏 */}
        <div
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '14px 16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span
              style={{
                fontSize: '12px',
                fontWeight: 600,
                color: 'var(--color-text-secondary)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                marginRight: '4px',
              }}
            >
              <Layers size={13} /> 六张网领域：
            </span>
            <button
              onClick={() => handleSelectSearchNet('')}
              style={{
                padding: '5px 12px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: searchNet === '' ? 600 : 500,
                cursor: 'pointer',
                background: searchNet === '' ? 'var(--color-primary)' : '#f8fafc',
                color: searchNet === '' ? '#ffffff' : 'var(--color-text)',
                border: `1px solid ${searchNet === '' ? 'var(--color-primary)' : 'var(--color-border)'}`,
              }}
            >
              全部领域
            </button>
            {(catalog?.nets || []).map((net) => {
              const active = searchNet === net.id;
              return (
                <button
                  key={net.id}
                  onClick={() => handleSelectSearchNet(net.id)}
                  title={net.summary}
                  style={{
                    padding: '5px 12px',
                    borderRadius: '999px',
                    fontSize: '12px',
                    fontWeight: active ? 600 : 500,
                    cursor: 'pointer',
                    background: active ? 'var(--color-primary)' : '#f8fafc',
                    color: active ? '#ffffff' : 'var(--color-text)',
                    border: `1px solid ${active ? 'var(--color-primary)' : 'var(--color-border)'}`,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  {net.name}
                  <span
                    style={{
                      fontSize: '11px',
                      opacity: active ? 0.9 : 0.65,
                    }}
                  >
                    ({net.source_count})
                  </span>
                </button>
              );
            })}
          </div>
          {activeNetSpec && (
            <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              {activeNetSpec.summary}
            </div>
          )}
        </div>

        {/* 多维组合检索栏 */}
        <div
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '16px',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '10px',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', flex: 1, minWidth: '280px' }}>
              <div style={{ position: 'relative', flex: '1 1 240px', maxWidth: '340px' }}>
                <Search
                  size={14}
                  style={{
                    position: 'absolute',
                    left: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--color-text-secondary)',
                  }}
                />
                <input
                  type="text"
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleSearchSubmit();
                  }}
                  placeholder="标题 / 采购人 / 项目编号 / 正文"
                  style={{
                    width: '100%',
                    padding: '7px 10px 7px 32px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '8px',
                    fontSize: '13px',
                    background: 'var(--color-surface)',
                    color: 'var(--color-text)',
                  }}
                />
              </div>

              <select
                value={searchNoticeType}
                onChange={(e) => {
                  setSearchNoticeType(e.target.value);
                  setSearchPage(1);
                  void loadNotices({ notice_type: e.target.value, page: 1 });
                }}
                style={{
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                }}
              >
                <option value="">全部公告类型</option>
                {(catalog?.notice_types || []).map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>

              <select
                value={searchArea}
                onChange={(e) => {
                  setSearchArea(e.target.value);
                  setSearchPage(1);
                  void loadNotices({ area: e.target.value, page: 1 });
                }}
                style={{
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                }}
              >
                <option value="">全部省份地区</option>
                {(catalog?.provinces || []).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>

              <select
                value={searchSourceId}
                onChange={(e) => {
                  setSearchSourceId(e.target.value);
                  setSearchPage(1);
                  void loadNotices({ source_id: e.target.value, page: 1 });
                }}
                style={{
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                  maxWidth: '200px',
                }}
              >
                <option value="">全部采集源头</option>
                {filteredSourceOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  fontSize: '13px',
                  color: 'var(--color-text)',
                  cursor: 'pointer',
                  padding: '0 4px',
                  userSelect: 'none',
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
                仅含附件
              </label>

              <button
                onClick={handleSearchSubmit}
                style={{
                  padding: '7px 14px',
                  background: 'var(--color-primary)',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <Search size={13} /> 查询
              </button>

              <button
                onClick={handleSearchReset}
                style={{
                  padding: '7px 12px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text-secondary)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <RotateCcw size={13} /> 重置
              </button>
            </div>

            <button
              onClick={() => setManualModalOpen(true)}
              style={{
                padding: '7px 14px',
                background: '#059669',
                color: '#ffffff',
                border: 'none',
                borderRadius: '8px',
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                flexShrink: 0,
              }}
            >
              <Plus size={14} /> 人工补录公告
            </button>
          </div>

          {searchTaskId && (
            <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span
                style={{
                  padding: '3px 10px',
                  borderRadius: '999px',
                  fontSize: '12px',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  border: '1px solid #bfdbfe',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                已按监控任务筛选
                <button
                  onClick={() => {
                    setSearchTaskId('');
                    setSearchPage(1);
                    void loadNotices({ task_id: '', page: 1 });
                  }}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: '#1d4ed8',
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
        </div>

        {/* 结果列表 */}
        <div
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '16px',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '12px',
              paddingBottom: '10px',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>
              共检索到 <strong style={{ color: 'var(--color-text)', fontSize: '14px' }}>{noticesTotal}</strong> 条结构化标讯
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                onClick={() => void loadNotices()}
                disabled={noticesLoading}
                style={{
                  padding: '5px 10px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  cursor: noticesLoading ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <RefreshCw
                  size={12}
                  style={noticesLoading ? { animation: 'spin 1s linear infinite' } : undefined}
                />
                刷新
              </button>
            </div>
          </div>

          {noticesLoading ? (
            <div style={{ textAlign: 'center', padding: '56px 0', color: 'var(--color-text-secondary)' }}>
              <Loader2 size={26} style={{ animation: 'spin 1s linear infinite', margin: '0 auto 10px' }} />
              <div style={{ fontSize: '13px' }}>正在检索结构化标讯库...</div>
            </div>
          ) : notices.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '56px 20px', color: 'var(--color-text-secondary)' }}>
              <Newspaper size={42} color="#cbd5e1" style={{ margin: '0 auto 12px' }} />
              <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                暂无符合条件的招投标公告
              </div>
              <div style={{ fontSize: '13px', marginBottom: '16px' }}>
                可切换至「六张网采集台」定向采集源头标讯，或点击「人工补录公告」粘贴公告正文自动提取
              </div>
              <div style={{ display: 'inline-flex', gap: '10px' }}>
                <button
                  onClick={() => setActiveTab('crawler')}
                  style={{
                    padding: '7px 14px',
                    background: 'var(--color-primary)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontSize: '13px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  <Globe size={14} /> 前往六张网采集台
                </button>
                <button
                  onClick={() => setManualModalOpen(true)}
                  style={{
                    padding: '7px 14px',
                    background: 'var(--color-surface)',
                    color: 'var(--color-text)',
                    border: '1px solid var(--color-border)',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontSize: '13px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  <Plus size={14} /> 人工补录公告
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {notices.map((item) => {
                const isConverting = convertingId === item.id;
                const isConfirmDelete = confirmDeleteId === item.id;
                const isDeleting = deletingNoticeId === item.id;
                return (
                  <div
                    key={item.id}
                    style={{
                      padding: '14px 16px',
                      border: '1px solid var(--color-border)',
                      borderRadius: '10px',
                      background: 'var(--color-surface)',
                      transition: 'border-color 0.15s ease',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '14px' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        {/* 标签行 */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' }}>
                          {renderNoticeTypeBadge(item.notice_type)}
                          {item.biz_net && (
                            <span
                              style={{
                                padding: '2px 8px',
                                borderRadius: '6px',
                                fontSize: '11px',
                                background: '#f1f5f9',
                                color: '#334155',
                                fontWeight: 500,
                              }}
                            >
                              {item.biz_net}
                            </span>
                          )}
                          {item.area && (
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '6px',
                                fontSize: '11px',
                                background: '#f8fafc',
                                color: '#475569',
                                border: '1px solid var(--color-border)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '3px',
                              }}
                            >
                              <MapPin size={10} /> {item.area}
                            </span>
                          )}
                          {item.has_annex && (
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '6px',
                                fontSize: '11px',
                                background: '#eef2ff',
                                color: '#4338ca',
                                fontWeight: 500,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '3px',
                              }}
                            >
                              <Paperclip size={10} /> 含附件{item.file_urls?.length ? ` (${item.file_urls.length})` : ''}
                            </span>
                          )}
                          {item.pub_date && (
                            <span
                              style={{
                                fontSize: '11px',
                                color: 'var(--color-text-secondary)',
                                marginLeft: 'auto',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '3px',
                              }}
                            >
                              <Clock size={11} /> 发布：{item.pub_date}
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
                              fontSize: '15px',
                              fontWeight: 600,
                              color: 'var(--color-text)',
                              lineHeight: 1.45,
                            }}
                          >
                            {item.title}
                          </button>
                        </div>

                        {/* 商务要素高亮行 */}
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            gap: '10px',
                            fontSize: '12px',
                            marginBottom: item.brief_text ? '7px' : '0',
                          }}
                        >
                          {item.budget && (
                            <span
                              style={{
                                padding: '3px 9px',
                                borderRadius: '6px',
                                background: 'linear-gradient(135deg, #fffbeb, #fef3c7)',
                                color: '#b45309',
                                border: '1px solid #fcd34d',
                                fontWeight: 700,
                                fontSize: '12px',
                              }}
                            >
                              {item.budget_label ? `${item.budget_label}：` : '预算/限价：'}
                              {item.budget}
                            </span>
                          )}
                          {item.winning_amount && (
                            <span
                              style={{
                                padding: '3px 9px',
                                borderRadius: '6px',
                                background: '#ecfdf5',
                                color: '#047857',
                                border: '1px solid #a7f3d0',
                                fontWeight: 700,
                                fontSize: '12px',
                              }}
                            >
                              中标金额：{item.winning_amount}
                            </span>
                          )}
                          {item.purchaser && (
                            <span
                              style={{
                                color: 'var(--color-text)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                              }}
                            >
                              <Building2 size={12} color="#64748b" />
                              采购人：{item.purchaser}
                            </span>
                          )}
                          {item.tender_end_time && (
                            <span
                              style={{
                                color: '#b91c1c',
                                fontWeight: 500,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                              }}
                            >
                              <Clock size={12} /> 截止：{item.tender_end_time}
                            </span>
                          )}
                          {item.project_code && (
                            <span style={{ color: 'var(--color-text-secondary)' }}>
                              编号：{item.project_code}
                            </span>
                          )}
                          {item.source && (
                            <span style={{ color: 'var(--color-text-secondary)' }}>
                              来源：{item.source}
                            </span>
                          )}
                        </div>

                        {item.brief_text && (
                          <div
                            style={{
                              fontSize: '12px',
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

                      {/* 行级操作列 */}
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
                            onClick={() => void openNoticeDrawer(item)}
                            style={{
                              padding: '6px 10px',
                              background: '#f8fafc',
                              color: 'var(--color-text)',
                              border: '1px solid var(--color-border)',
                              borderRadius: '6px',
                              cursor: 'pointer',
                              fontSize: '12px',
                              fontWeight: 500,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <Eye size={13} /> 结构化详情
                          </button>

                          <button
                            onClick={() => void handleConvertToProject(item, true)}
                            disabled={isConverting}
                            style={{
                              padding: '6px 11px',
                              background: isConverting ? '#94a3b8' : 'var(--color-primary)',
                              color: '#ffffff',
                              border: 'none',
                              borderRadius: '6px',
                              cursor: isConverting ? 'not-allowed' : 'pointer',
                              fontSize: '12px',
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {isConverting ? (
                              <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                            ) : (
                              <FolderPlus size={13} />
                            )}
                            {isConverting ? '立项中...' : '一键立项解读'}
                          </button>
                        </div>

                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{
                              padding: '4px 8px',
                              fontSize: '11px',
                              color: 'var(--color-text-secondary)',
                              border: '1px solid var(--color-border)',
                              borderRadius: '6px',
                              textDecoration: 'none',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                            }}
                          >
                            <ExternalLink size={11} /> 原文
                          </a>

                          {isConfirmDelete ? (
                            <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                              <button
                                onClick={() => void handleDeleteNotice(item.id)}
                                disabled={isDeleting}
                                style={{
                                  padding: '4px 8px',
                                  fontSize: '11px',
                                  background: '#dc2626',
                                  color: '#ffffff',
                                  border: 'none',
                                  borderRadius: '6px',
                                  cursor: isDeleting ? 'not-allowed' : 'pointer',
                                }}
                              >
                                {isDeleting ? '删除中' : '确认删除'}
                              </button>
                              <button
                                onClick={() => setConfirmDeleteId(null)}
                                style={{
                                  padding: '4px 7px',
                                  fontSize: '11px',
                                  background: 'var(--color-surface)',
                                  color: 'var(--color-text-secondary)',
                                  border: '1px solid var(--color-border)',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                }}
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              onClick={() => setConfirmDeleteId(item.id)}
                              title="删除该条标讯"
                              style={{
                                padding: '4px 7px',
                                background: '#fef2f2',
                                color: '#dc2626',
                                border: '1px solid #fecaca',
                                borderRadius: '6px',
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                              }}
                            >
                              <Trash2 size={12} />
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
            style={{
              marginTop: '16px',
              paddingTop: '12px',
              borderTop: '1px solid var(--color-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '10px',
              fontSize: '12px',
              color: 'var(--color-text-secondary)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span>
                共 {noticesTotal} 条，第 {searchPage} / {totalPages} 页
              </span>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                每页
                <select
                  value={searchPageSize}
                  onChange={(e) => handlePageSizeChange(Number(e.target.value))}
                  style={{
                    padding: '3px 6px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '6px',
                    fontSize: '12px',
                    background: 'var(--color-surface)',
                    color: 'var(--color-text)',
                  }}
                >
                  <option value={10}>10 条</option>
                  <option value={20}>20 条</option>
                  <option value={50}>50 条</option>
                </select>
              </label>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button
                onClick={() => handlePageChange(searchPage - 1)}
                disabled={searchPage <= 1 || noticesLoading}
                style={{
                  padding: '5px 10px',
                  background: 'var(--color-surface)',
                  color: searchPage <= 1 ? '#94a3b8' : 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  cursor: searchPage <= 1 ? 'not-allowed' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '3px',
                }}
              >
                <ChevronLeft size={13} /> 上一页
              </button>
              <button
                onClick={() => handlePageChange(searchPage + 1)}
                disabled={searchPage >= totalPages || noticesLoading}
                style={{
                  padding: '5px 10px',
                  background: 'var(--color-surface)',
                  color: searchPage >= totalPages ? '#94a3b8' : 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  cursor: searchPage >= totalPages ? 'not-allowed' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '3px',
                }}
              >
                下一页 <ChevronRight size={13} />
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
        <div
          style={{
            background: 'var(--color-surface)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '18px',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '14px',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div>
              <h3 style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-text)' }}>
                六张网定向采集参数配置
              </h3>
              <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                配置回溯时间窗口、关键词漏斗与礼貌限流节奏，点击单源或整网立即直采并自动完成 6 级结构化提取
              </p>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              {openBreakerCount > 0 && (
                <button
                  onClick={() => void handleResetBreaker()}
                  disabled={resettingBreakerId === '__all__'}
                  style={{
                    padding: '7px 12px',
                    background: '#fff7ed',
                    color: '#c2410c',
                    border: '1px solid #fdba74',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  <RotateCcw size={13} /> 重置全部熔断 ({openBreakerCount})
                </button>
              )}
              <button
                onClick={() => void handleDirectCrawlNet(crawlerNetFilter, currentNetLabel)}
                disabled={isBusy || sources.length === 0}
                style={{
                  padding: '8px 16px',
                  background: isBusy ? '#94a3b8' : 'var(--color-primary)',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: isBusy ? 'not-allowed' : 'pointer',
                  fontSize: '13px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                {crawlingTarget === `net:${crawlerNetFilter}` ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Zap size={14} />
                )}
                {crawlingTarget === `net:${crawlerNetFilter}`
                  ? '正在批量采集...'
                  : `一键采集当前所选领域全部源头（${currentNetLabel}）`}
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
              gap: '12px',
              marginBottom: '14px',
            }}
          >
            <div>
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                采集时间范围
              </label>
              <select
                value={crawlLookbackHours}
                onChange={(e) => setCrawlLookbackHours(Number(e.target.value))}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                }}
              >
                {spanOptions.map((sp) => (
                  <option key={sp.code} value={sp.hours}>
                    {sp.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                站内 / 过滤关键词（可选）
              </label>
              <input
                type="text"
                value={crawlKeywords}
                onChange={(e) => setCrawlKeywords(e.target.value)}
                placeholder="如：智慧电网, 算力中心"
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                }}
              />
            </div>

            <div>
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                必含关键词（可选）
              </label>
              <input
                type="text"
                value={crawlMustContain}
                onChange={(e) => setCrawlMustContain(e.target.value)}
                placeholder="逗号分隔，全部满足"
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                }}
              />
            </div>

            <div>
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                排除关键词（可选）
              </label>
              <input
                type="text"
                value={crawlExclude}
                onChange={(e) => setCrawlExclude(e.target.value)}
                placeholder="如：流标, 废标, 更正"
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                }}
              />
            </div>

            <div>
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                单栏目最大翻页数
              </label>
              <select
                value={crawlMaxPages}
                onChange={(e) => setCrawlMaxPages(Number(e.target.value))}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                }}
              >
                {[1, 2, 3, 4, 5].map((p) => (
                  <option key={p} value={p}>
                    最多 {p} 页
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                采集节奏
              </label>
              <select
                value={crawlPace}
                onChange={(e) => setCrawlPace(e.target.value)}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                }}
              >
                {PACE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 领域切换胶囊 */}
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>
              筛选业务网：
            </span>
            <button
              onClick={() => setCrawlerNetFilter('all')}
              style={{
                padding: '4px 12px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: crawlerNetFilter === 'all' ? 600 : 500,
                cursor: 'pointer',
                background: crawlerNetFilter === 'all' ? 'var(--color-primary)' : '#f8fafc',
                color: crawlerNetFilter === 'all' ? '#ffffff' : 'var(--color-text)',
                border: `1px solid ${crawlerNetFilter === 'all' ? 'var(--color-primary)' : 'var(--color-border)'}`,
              }}
            >
              全部 ({sources.length})
            </button>
            {nets.map((net) => {
              const active = crawlerNetFilter === net.id;
              return (
                <button
                  key={net.id}
                  onClick={() => setCrawlerNetFilter(net.id)}
                  style={{
                    padding: '4px 12px',
                    borderRadius: '999px',
                    fontSize: '12px',
                    fontWeight: active ? 600 : 500,
                    cursor: 'pointer',
                    background: active ? 'var(--color-primary)' : '#f8fafc',
                    color: active ? '#ffffff' : 'var(--color-text)',
                    border: `1px solid ${active ? 'var(--color-primary)' : 'var(--color-border)'}`,
                  }}
                >
                  {net.name} ({net.source_count})
                </button>
              );
            })}
          </div>
        </div>

        {/* 采集战报横幅 */}
        {crawlReport && (
          <div
            style={{
              background: 'linear-gradient(135deg, #eff6ff, #f8fafc)',
              border: '1px solid #bfdbfe',
              borderRadius: '12px',
              padding: '16px 18px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '10px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle2 size={18} color="#1d4ed8" />
                <span style={{ fontSize: '14px', fontWeight: 700, color: '#1e3a8a' }}>
                  采集战报：{crawlReport.targetLabel}
                </span>
                {crawlReport.data.crawled_at && (
                  <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                    {new Date(crawlReport.data.crawled_at).toLocaleTimeString()}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  onClick={() => {
                    setActiveTab('notices');
                    setSearchPage(1);
                    void loadNotices({ page: 1 });
                  }}
                  style={{
                    padding: '6px 12px',
                    background: 'var(--color-primary)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '7px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  前往搜索库查看 <ArrowRight size={13} />
                </button>
                <button
                  onClick={() => setCrawlReport(null)}
                  style={{
                    padding: '5px',
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--color-text-secondary)',
                    cursor: 'pointer',
                  }}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '10px' }}>
              <div style={{ background: 'var(--color-surface)', padding: '10px 12px', borderRadius: '8px', border: '1px solid #dbeafe' }}>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>本次扫描条数</div>
                <div style={{ fontSize: '22px', fontWeight: 700, color: 'var(--color-text)' }}>
                  {crawlReport.data.total_crawled ?? 0}
                </div>
              </div>
              <div style={{ background: 'var(--color-surface)', padding: '10px 12px', borderRadius: '8px', border: '1px solid #dbeafe' }}>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>条件匹配条数</div>
                <div style={{ fontSize: '22px', fontWeight: 700, color: '#2563eb' }}>
                  {crawlReport.data.after_filter ?? 0}
                </div>
              </div>
              <div style={{ background: 'var(--color-surface)', padding: '10px 12px', borderRadius: '8px', border: '1px solid #bbf7d0' }}>
                <div style={{ fontSize: '11px', color: '#166534' }}>新增入库条数</div>
                <div style={{ fontSize: '22px', fontWeight: 700, color: '#059669' }}>
                  {crawlReport.data.saved_count ?? 0}
                </div>
              </div>
              <div style={{ background: 'var(--color-surface)', padding: '10px 12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>跨平台 MD5 去重跳过</div>
                <div style={{ fontSize: '22px', fontWeight: 700, color: '#475569' }}>
                  {crawlReport.data.duplicates_skipped ?? 0}
                </div>
              </div>
            </div>

            {crawlReport.data.blocked_sites && crawlReport.data.blocked_sites.length > 0 && (
              <div
                style={{
                  marginTop: '12px',
                  padding: '10px 12px',
                  background: '#fffbeb',
                  border: '1px solid #fcd34d',
                  borderRadius: '8px',
                  fontSize: '12px',
                  color: '#92400e',
                }}
              >
                <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                  <ShieldAlert size={14} /> 合规访问中止提示（检测到安全验证/登录门禁，系统已主动合规跳过）：
                </div>
                {crawlReport.data.blocked_sites.map((b, idx) => (
                  <div key={idx} style={{ paddingLeft: '20px', lineHeight: 1.6 }}>
                    • {b.site || b.source_id}：{b.reason}
                  </div>
                ))}
              </div>
            )}

            {crawlReport.data.errors && crawlReport.data.errors.length > 0 && (
              <div
                style={{
                  marginTop: '10px',
                  padding: '10px 12px',
                  background: '#fef2f2',
                  border: '1px solid #fecaca',
                  borderRadius: '8px',
                  fontSize: '12px',
                  color: '#991b1b',
                }}
              >
                <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                  <AlertTriangle size={14} /> 部分源头采集提醒：
                </div>
                {crawlReport.data.errors.map((err, idx) => (
                  <div key={idx} style={{ paddingLeft: '20px', lineHeight: 1.6 }}>
                    • {err.site || err.source_id}：{err.error}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 按六张网分组展示 16 个内置招投标源头卡片 */}
        {catalogLoading && !catalog ? (
          <div style={{ textAlign: 'center', padding: '48px', color: 'var(--color-text-secondary)' }}>
            <Loader2 size={24} style={{ animation: 'spin 1s linear infinite', margin: '0 auto 8px' }} />
            <div style={{ fontSize: '13px' }}>正在加载六张网 16 源头目录...</div>
          </div>
        ) : (
          visibleNets.map((net) => {
            const netSources = sources.filter((s) => s.net_id === net.id);
            if (netSources.length === 0) return null;
            return (
              <div
                key={net.id}
                style={{
                  background: 'var(--color-surface)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '12px',
                  padding: '16px 18px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '12px',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <h4 style={{ fontSize: '15px', fontWeight: 700, color: 'var(--color-text)' }}>
                        {net.name}
                      </h4>
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          background: '#eff6ff',
                          color: '#1d4ed8',
                          fontWeight: 600,
                        }}
                      >
                        {netSources.length} 个源头
                      </span>
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                      {net.summary}
                    </div>
                  </div>
                  <button
                    onClick={() => void handleDirectCrawlNet(net.id, net.name)}
                    disabled={isBusy}
                    style={{
                      padding: '6px 12px',
                      background: isBusy ? '#cbd5e1' : '#f1f5f9',
                      color: isBusy ? '#64748b' : 'var(--color-text)',
                      border: '1px solid var(--color-border)',
                      borderRadius: '7px',
                      cursor: isBusy ? 'not-allowed' : 'pointer',
                      fontSize: '12px',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                    }}
                  >
                    {crawlingTarget === `net:${net.id}` ? (
                      <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Play size={12} />
                    )}
                    采集本网全部源
                  </button>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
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
                        style={{
                          border: `1px solid ${breakerOpen ? '#fca5a5' : 'var(--color-border)'}`,
                          borderRadius: '10px',
                          padding: '14px',
                          background: breakerOpen ? '#fffbfb' : '#fcfdff',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: '10px',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                            <div style={{ fontWeight: 600, fontSize: '14px', color: 'var(--color-text)', lineHeight: 1.4 }}>
                              {src.name}
                            </div>
                            <a
                              href={src.home_url || src.origin}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="打开源头官网"
                              style={{ color: 'var(--color-text-secondary)', flexShrink: 0 }}
                            >
                              <ExternalLink size={13} />
                            </a>
                          </div>

                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '5px',
                                fontSize: '11px',
                                fontWeight: 600,
                                background: isHybrid ? '#f3e8ff' : '#ecfdf5',
                                color: isHybrid ? '#7e22ce' : '#047857',
                              }}
                            >
                              {isHybrid ? '混合动态' : 'HTTP 直采'}
                            </span>
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '5px',
                                fontSize: '11px',
                                background: '#f1f5f9',
                                color: '#475569',
                              }}
                            >
                              {src.industry}
                            </span>
                            <span
                              style={{
                                padding: '2px 7px',
                                borderRadius: '5px',
                                fontSize: '11px',
                                background: '#f8fafc',
                                color: '#475569',
                                border: '1px solid var(--color-border)',
                              }}
                            >
                              {src.channels.length} 个栏目
                            </span>
                            {src.supports_keyword_search && (
                              <span
                                style={{
                                  padding: '2px 7px',
                                  borderRadius: '5px',
                                  fontSize: '11px',
                                  background: '#eff6ff',
                                  color: '#1d4ed8',
                                }}
                              >
                                支持站内关键词直搜
                              </span>
                            )}
                          </div>

                          <div
                            style={{
                              marginTop: '8px',
                              fontSize: '11px',
                              color: 'var(--color-text-secondary)',
                              lineHeight: 1.5,
                            }}
                          >
                            栏目：{src.channels.slice(0, 4).map((c) => c.name).join(' / ')}
                            {src.channels.length > 4 ? ` 等 ${src.channels.length} 项` : ''}
                          </div>

                          {breakerOpen && (
                            <div
                              style={{
                                marginTop: '8px',
                                padding: '8px 10px',
                                background: '#fef2f2',
                                border: '1px solid #fecaca',
                                borderRadius: '7px',
                                fontSize: '11px',
                                color: '#991b1b',
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                                <span style={{ fontWeight: 600 }}>
                                  熔断冷却中（失败 {src.breaker?.failures} 次，至 {formatOpenUntil(src.breaker?.open_until)}）
                                </span>
                                <button
                                  onClick={() => void handleResetBreaker(src.id)}
                                  disabled={resettingBreakerId === src.id}
                                  style={{
                                    padding: '2px 8px',
                                    background: '#ffffff',
                                    color: '#dc2626',
                                    border: '1px solid #fca5a5',
                                    borderRadius: '5px',
                                    cursor: 'pointer',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    flexShrink: 0,
                                  }}
                                >
                                  {resettingBreakerId === src.id ? '重置中...' : '重置熔断'}
                                </button>
                              </div>
                              {src.breaker?.last_error && (
                                <div style={{ marginTop: '3px', opacity: 0.85, wordBreak: 'break-word' }}>
                                  原因：{src.breaker.last_error}
                                </div>
                              )}
                            </div>
                          )}

                          {!breakerOpen && isHybrid && catalog?.browser && !catalog.browser.available && (
                            <div style={{ marginTop: '6px', fontSize: '11px', color: '#92400e' }}>
                              注：该源支持动态渲染，当前环境未检测到本地浏览器驱动，仅尝试 HTTP 直采。
                            </div>
                          )}
                        </div>

                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '6px', borderTop: '1px dashed var(--color-border)' }}>
                          <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                            {src.net_name}
                          </span>
                          <button
                            onClick={() => void handleDirectCrawlSource(src)}
                            disabled={isBusy}
                            style={{
                              padding: '6px 12px',
                              background: isCrawlingThis
                                ? '#94a3b8'
                                : isBusy
                                  ? '#e2e8f0'
                                  : 'var(--color-primary)',
                              color: isBusy && !isCrawlingThis ? '#64748b' : '#ffffff',
                              border: 'none',
                              borderRadius: '7px',
                              cursor: isBusy ? 'not-allowed' : 'pointer',
                              fontSize: '12px',
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                            }}
                          >
                            {isCrawlingThis ? (
                              <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                            ) : (
                              <Play size={12} />
                            )}
                            {isCrawlingThis ? '采集中...' : '立即采集此源'}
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
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px', marginBottom: '20px' }}>
        <div
          style={{
            padding: '16px',
            background: 'linear-gradient(135deg, #fef2f2, #fff1f2)',
            borderRadius: '12px',
            border: '1px solid #fecaca',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <Flame size={18} color="#dc2626" />
            <span style={{ fontSize: '13px', color: '#991b1b', fontWeight: 500 }}>今日热点</span>
          </div>
          <div style={{ fontSize: '32px', fontWeight: 700, color: '#dc2626' }}>{hotStats.hot_count}</div>
          <div style={{ fontSize: '11px', color: '#b91c1c', marginTop: '2px' }}>紧急/重要招标信息</div>
        </div>
        <div
          style={{
            padding: '16px',
            background: 'linear-gradient(135deg, #eff6ff, #e0f2fe)',
            borderRadius: '12px',
            border: '1px solid #bfdbfe',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <Briefcase size={18} color="#2563eb" />
            <span style={{ fontSize: '13px', color: '#1e40af', fontWeight: 500 }}>今日商机</span>
          </div>
          <div style={{ fontSize: '32px', fontWeight: 700, color: '#2563eb' }}>{hotStats.business_count}</div>
          <div style={{ fontSize: '11px', color: '#1d4ed8', marginTop: '2px' }}>招标/采购/中标机会</div>
        </div>
        <div
          style={{
            padding: '16px',
            background: 'linear-gradient(135deg, #f0fdf4, #dcfce7)',
            borderRadius: '12px',
            border: '1px solid #bbf7d0',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
            <Newspaper size={18} color="#16a34a" />
            <span style={{ fontSize: '13px', color: '#166534', fontWeight: 500 }}>今日总计</span>
          </div>
          <div style={{ fontSize: '32px', fontWeight: 700, color: '#16a34a' }}>{hotStats.total}</div>
          <div style={{ fontSize: '11px', color: '#15803d', marginTop: '2px' }}>
            {hotStats.date || getTodayIso()} 采集总量
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
        <div style={{ display: 'flex', gap: '6px' }}>
          {(
            [
              { key: 'all' as HotCategory, label: '全部', icon: <Newspaper size={13} /> },
              { key: 'hot' as HotCategory, label: '热点', icon: <Flame size={13} /> },
              { key: 'business' as HotCategory, label: '商机', icon: <Briefcase size={13} /> },
            ] as const
          ).map((cat) => (
            <button
              key={cat.key}
              onClick={() => setHotCategory(cat.key)}
              style={{
                padding: '6px 14px',
                background: hotCategory === cat.key ? 'var(--color-primary)' : 'var(--color-surface)',
                color: hotCategory === cat.key ? 'white' : 'var(--color-text)',
                border: `1px solid ${hotCategory === cat.key ? 'var(--color-primary)' : 'var(--color-border)'}`,
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '12px',
                fontWeight: 500,
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              {cat.icon} {cat.label}
            </button>
          ))}
        </div>
        <button
          onClick={handleRefreshHot}
          disabled={hotRefreshing}
          style={{
            padding: '6px 14px',
            background: hotRefreshing ? '#94a3b8' : '#475569',
            color: 'white',
            border: 'none',
            borderRadius: '6px',
            cursor: hotRefreshing ? 'not-allowed' : 'pointer',
            fontSize: '12px',
            fontWeight: 500,
            display: 'flex',
            alignItems: 'center',
            gap: '4px',
          }}
        >
          {hotRefreshing ? (
            <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
          ) : (
            <Zap size={13} />
          )}
          {hotRefreshing ? '刷新中...' : '立即刷新'}
        </button>
      </div>

      {hotLoading ? (
        <div style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-secondary)' }}>
          <Loader2 size={24} style={{ animation: 'spin 1s linear infinite', margin: '0 auto' }} />
          <div style={{ marginTop: '8px', fontSize: '13px' }}>加载中...</div>
        </div>
      ) : hotItems.length === 0 ? (
        <div
          style={{
            textAlign: 'center',
            padding: '60px',
            color: 'var(--color-text-secondary)',
            background: 'var(--color-surface)',
            borderRadius: '12px',
            border: '1px solid var(--color-border)',
          }}
        >
          <TrendingUp size={48} color="#cbd5e1" style={{ margin: '0 auto 12px' }} />
          <div style={{ fontSize: '14px', fontWeight: 500, marginBottom: '4px' }}>今日暂无热点数据</div>
          <div style={{ fontSize: '12px' }}>点击“立即刷新”从监控任务中获取最新招标信息，或在“六张网采集台”定向抓取</div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {hotItems.map((item, idx) => {
            const isConverting = convertingId === item.id;
            const snippet = item.brief_text || item.content || '';
            return (
              <div
                key={item.id || idx}
                style={{
                  padding: '14px 16px',
                  background: 'var(--color-surface)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '10px',
                  borderLeft: item.is_hot
                    ? '3px solid #dc2626'
                    : item.category === 'business'
                      ? '3px solid #2563eb'
                      : '3px solid #16a34a',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '14px' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '6px' }}>
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 600 }}>
                        #{idx + 1}
                      </span>
                      {getCategoryBadge(item.category)}
                      {item.notice_type && renderNoticeTypeBadge(item.notice_type)}
                      {item.area && (
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: '6px',
                            fontSize: '11px',
                            background: '#f8fafc',
                            color: '#475569',
                            border: '1px solid var(--color-border)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                          }}
                        >
                          <MapPin size={10} /> {item.area}
                        </span>
                      )}
                      {item.biz_net && (
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: '6px',
                            fontSize: '11px',
                            background: '#f1f5f9',
                            color: '#334155',
                          }}
                        >
                          {item.biz_net}
                        </span>
                      )}
                    </div>

                    <div style={{ marginBottom: '6px' }}>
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
                    </div>

                    {(item.budget || item.purchaser || item.tender_end_time) && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', fontSize: '12px', marginBottom: '6px' }}>
                        {item.budget && (
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '6px',
                              background: '#fffbeb',
                              color: '#b45309',
                              border: '1px solid #fcd34d',
                              fontWeight: 700,
                            }}
                          >
                            预算：{item.budget}
                          </span>
                        )}
                        {item.purchaser && (
                          <span style={{ color: 'var(--color-text)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Building2 size={12} color="#64748b" /> 采购人：{item.purchaser}
                          </span>
                        )}
                        {item.tender_end_time && (
                          <span style={{ color: '#b91c1c', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                            <Clock size={12} /> 截止：{item.tender_end_time}
                          </span>
                        )}
                      </div>
                    )}

                    {snippet && (
                      <div
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-secondary)',
                          marginTop: '4px',
                          lineHeight: 1.6,
                          maxHeight: '42px',
                          overflow: 'hidden',
                        }}
                      >
                        {snippet.substring(0, 160)}
                        {snippet.length > 160 ? '...' : ''}
                      </div>
                    )}

                    <div
                      style={{
                        fontSize: '11px',
                        color: 'var(--color-text-secondary)',
                        marginTop: '8px',
                        display: 'flex',
                        gap: '12px',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                      }}
                    >
                      {item.pub_date && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                          <Clock size={10} /> {item.pub_date}
                        </span>
                      )}
                      {item.source && (
                        <span>来源：{item.source.length > 26 ? `${item.source.substring(0, 26)}...` : item.source}</span>
                      )}
                      {item.keyword_score > 0 && (
                        <span style={{ color: '#059669' }}>关键词分：{item.keyword_score.toFixed(1)}</span>
                      )}
                      {item.relevance_score > 0 && (
                        <span style={{ color: '#475569' }}>AI 相关性：{(item.relevance_score * 100).toFixed(0)}%</span>
                      )}
                    </div>
                  </div>

                  <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '8px' }}>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontSize: '20px', fontWeight: 700, color: getHotScoreColor(item.hot_score || 0), lineHeight: 1.1 }}>
                        {(item.hot_score || 0).toFixed(1)}
                      </div>
                      <div style={{ fontSize: '10px', color: 'var(--color-text-secondary)' }}>热度评分</div>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <button
                        onClick={() => void openNoticeDrawer(item)}
                        style={{
                          padding: '5px 9px',
                          background: '#f8fafc',
                          color: 'var(--color-text)',
                          border: '1px solid var(--color-border)',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '12px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '3px',
                        }}
                      >
                        <Eye size={12} /> 详情
                      </button>
                      <button
                        onClick={() => void handleConvertToProject(item, true)}
                        disabled={isConverting}
                        style={{
                          padding: '5px 10px',
                          background: isConverting ? '#94a3b8' : 'var(--color-primary)',
                          color: '#ffffff',
                          border: 'none',
                          borderRadius: '6px',
                          cursor: isConverting ? 'not-allowed' : 'pointer',
                          fontSize: '12px',
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        }}
                      >
                        {isConverting ? (
                          <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                        ) : (
                          <FolderPlus size={12} />
                        )}
                        一键立项解读
                      </button>
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="打开原文"
                        style={{ color: 'var(--color-text-secondary)', padding: '4px' }}
                      >
                        <ExternalLink size={13} />
                      </a>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  // ========== Tab 4: 定时监控任务 ==========
  const renderTasksTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 企业画像配置卡片（用于 AI 语义过滤） */}
      <div
        style={{
          background: 'var(--color-surface)',
          borderRadius: '12px',
          padding: '16px 20px',
          border: '1px solid var(--color-border)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', fontWeight: 600 }}>
            <Sparkles size={15} color="#1a56db" />
            企业画像描述（用于监控任务「AI 语义过滤」）
          </div>
          <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            相关性阈值：
            <select
              value={semanticThreshold}
              onChange={(e) => setSemanticThreshold(Number(e.target.value))}
              style={{
                padding: '4px 8px',
                border: '1px solid var(--color-border)',
                borderRadius: '6px',
                fontSize: '12px',
                background: 'var(--color-surface)',
                color: 'var(--color-text)',
              }}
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
          style={{
            width: '100%',
            padding: '9px 12px',
            border: '1px solid var(--color-border)',
            borderRadius: '8px',
            fontSize: '13px',
            lineHeight: 1.5,
            resize: 'vertical',
            color: 'var(--color-text)',
            background: '#f8fafc',
          }}
        />
      </div>

      {/* 监控任务列表与新建面板 */}
      <div
        style={{
          background: 'var(--color-surface)',
          borderRadius: '12px',
          padding: '20px',
          border: '1px solid var(--color-border)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <div>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>定时监控任务</h3>
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
              配置多源关键词漏斗规则，支持后台自动周期巡检与跨平台指纹去重入库
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              onClick={() => void loadTasks()}
              style={{
                padding: '6px 10px',
                background: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                borderRadius: '6px',
                cursor: 'pointer',
              }}
              title="刷新任务列表"
            >
              <RefreshCw size={14} />
            </button>
            <button
              onClick={() => setShowAddTask((prev) => !prev)}
              style={{
                padding: '6px 14px',
                background: 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: 500,
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <Plus size={14} /> {showAddTask ? '收起表单' : '新建监控任务'}
            </button>
          </div>
        </div>

        {showAddTask && (
          <div
            style={{
              marginBottom: '18px',
              padding: '16px',
              border: '1px solid #bfdbfe',
              background: '#f8fafc',
              borderRadius: '10px',
            }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginBottom: '12px' }}>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  任务名称 *
                </label>
                <input
                  type="text"
                  value={newTaskName}
                  onChange={(e) => setNewTaskName(e.target.value)}
                  placeholder="如：电网与算力中心项目监控"
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                />
              </div>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  包含关键词（逗号分隔，命中任意即匹配）*
                </label>
                <input
                  type="text"
                  value={newTaskKeywords}
                  onChange={(e) => setNewTaskKeywords(e.target.value)}
                  placeholder="智慧城市, 算力, 变电站"
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                />
              </div>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  必含关键词（可选，须全部包含）
                </label>
                <input
                  type="text"
                  value={newTaskMustContain}
                  onChange={(e) => setNewTaskMustContain(e.target.value)}
                  placeholder="如：招标, 系统"
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                />
              </div>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  排除关键词（可选，命中即剔除）
                </label>
                <input
                  type="text"
                  value={newTaskExclude}
                  onChange={(e) => setNewTaskExclude(e.target.value)}
                  placeholder="如：流标, 废标, 已结束"
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px', marginBottom: '12px' }}>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  采集回溯范围
                </label>
                <select
                  value={newTaskLookback}
                  onChange={(e) => setNewTaskLookback(Number(e.target.value))}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                >
                  {spanOptions.map((sp) => (
                    <option key={sp.code} value={sp.hours}>
                      {sp.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  单栏目最大翻页数
                </label>
                <select
                  value={newTaskMaxPages}
                  onChange={(e) => setNewTaskMaxPages(Number(e.target.value))}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                >
                  {[1, 2, 3, 4, 5].map((p) => (
                    <option key={p} value={p}>
                      最多 {p} 页
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                  巡检间隔（分钟）
                </label>
                <input
                  type="number"
                  min={15}
                  max={1440}
                  value={newTaskInterval}
                  onChange={(e) => setNewTaskInterval(Math.max(15, Number(e.target.value) || 60))}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
                />
              </div>
            </div>

            {/* 点选六张网 */}
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '6px' }}>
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
                      style={{
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontSize: '12px',
                        cursor: 'pointer',
                        background: selected ? 'var(--color-primary)' : '#ffffff',
                        color: selected ? '#ffffff' : 'var(--color-text)',
                        border: `1px solid ${selected ? 'var(--color-primary)' : 'var(--color-border)'}`,
                      }}
                    >
                      {selected ? '✓ ' : '+ '}
                      {net.name}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 勾选 16 个内置采集源头 */}
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '6px' }}>
                精准勾选内置采集源头（已选 {newTaskSources.length} / {catalog?.sources.length || 0}）
              </label>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                  gap: '6px',
                  maxHeight: '165px',
                  overflowY: 'auto',
                  padding: '8px',
                  background: '#ffffff',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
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
                        fontSize: '12px',
                        cursor: 'pointer',
                        color: 'var(--color-text)',
                        padding: '3px 4px',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleNewTaskSource(src.id)}
                      />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${src.name} (${src.net_name})`}>
                        {src.name}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* 附加自定义网址 */}
            <div style={{ marginBottom: '14px' }}>
              <label style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)', display: 'block', marginBottom: '4px' }}>
                附加自定义监控网址（逗号分隔，可选）
              </label>
              <input
                type="text"
                value={newTaskCustomSites}
                onChange={(e) => setNewTaskCustomSites(e.target.value)}
                placeholder="https://example.gov.cn/zbgg, https://..."
                style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '13px', background: '#ffffff' }}
              />
            </div>

            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                onClick={() => void handleAddTask()}
                disabled={creatingTask}
                style={{
                  padding: '7px 18px',
                  background: creatingTask ? '#94a3b8' : '#059669',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: creatingTask ? 'not-allowed' : 'pointer',
                  fontSize: '13px',
                  fontWeight: 600,
                }}
              >
                {creatingTask ? '创建中...' : '确认创建'}
              </button>
              <button
                onClick={() => setShowAddTask(false)}
                style={{
                  padding: '7px 16px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  fontSize: '13px',
                }}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {tasks.length === 0 ? (
          <p style={{ color: 'var(--color-text-secondary)', textAlign: 'center', padding: '28px', fontSize: '14px' }}>
            暂无定时监控任务，点击“新建监控任务”开始配置
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {tasks.map((task) => {
              const isRunning = runningTaskId === task.id;
              const taskNetNames = (task.biz_nets || []).map((nid) => netMap.get(nid) || nid);
              const taskSiteNames = (task.sites || []).map((sid) => sourceMap.get(sid)?.name || sid);
              return (
                <div
                  key={task.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    padding: '14px 16px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '10px',
                    opacity: task.enabled ? 1 : 0.65,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ flex: 1, minWidth: '260px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                        {task.name}
                      </span>
                      <span
                        style={{
                          padding: '1px 7px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          background: task.enabled ? '#ecfdf5' : '#f1f5f9',
                          color: task.enabled ? '#059669' : '#64748b',
                        }}
                      >
                        {task.enabled ? '自动监控中' : '已暂停'}
                      </span>
                      <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                        回溯 {task.lookback_hours ?? 72}h · {task.max_pages ?? 2} 页 · 每 {task.interval_minutes ?? 60} 分钟
                      </span>
                    </div>

                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '5px', lineHeight: 1.6 }}>
                      <span>关键词：{task.keywords || '（全部）'}</span>
                      {task.must_contain_keywords && (
                        <span style={{ marginLeft: '10px', color: '#047857' }}>
                          必含：{task.must_contain_keywords}
                        </span>
                      )}
                      {task.exclude_keywords && (
                        <span style={{ marginLeft: '10px', color: '#b91c1c' }}>
                          排除：{task.exclude_keywords}
                        </span>
                      )}
                    </div>

                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '4px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                      {taskNetNames.length > 0 && <span>业务网：{taskNetNames.join('、')}</span>}
                      {taskSiteNames.length > 0 && (
                        <span>
                          指定源：{taskSiteNames.slice(0, 4).join('、')}
                          {taskSiteNames.length > 4 ? ` 等 ${taskSiteNames.length} 个` : ''}
                        </span>
                      )}
                      {task.last_run_at && (
                        <span>上次运行：{new Date(task.last_run_at).toLocaleString()}</span>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <button
                      onClick={() => void handleRunTask(task)}
                      disabled={Boolean(runningTaskId)}
                      style={{
                        padding: '5px 10px',
                        background: isRunning ? '#94a3b8' : '#2563eb',
                        color: 'white',
                        border: 'none',
                        borderRadius: '6px',
                        cursor: runningTaskId ? 'not-allowed' : 'pointer',
                        fontSize: '12px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      {isRunning ? (
                        <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                      ) : (
                        <Play size={12} />
                      )}
                      {isRunning ? taskActionLabel || '运行中' : '立即爬取'}
                    </button>

                    <button
                      onClick={() => void handleSemanticFilter(task)}
                      disabled={Boolean(runningTaskId)}
                      style={{
                        padding: '5px 10px',
                        background: '#475569',
                        color: 'white',
                        border: 'none',
                        borderRadius: '6px',
                        cursor: runningTaskId ? 'not-allowed' : 'pointer',
                        fontSize: '12px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      <Filter size={12} /> AI过滤
                    </button>

                    <button
                      onClick={() => void handleViewTaskResults(task)}
                      style={{
                        padding: '5px 10px',
                        background: '#0f766e',
                        color: 'white',
                        border: 'none',
                        borderRadius: '6px',
                        cursor: 'pointer',
                        fontSize: '12px',
                      }}
                    >
                      查看结果
                    </button>

                    <button
                      onClick={() => void handleToggleTask(task)}
                      style={{
                        padding: '5px 10px',
                        background: task.enabled ? '#ecfdf5' : '#f8fafc',
                        color: task.enabled ? '#059669' : '#6b7280',
                        border: '1px solid var(--color-border)',
                        borderRadius: '6px',
                        cursor: 'pointer',
                        fontSize: '12px',
                      }}
                    >
                      {task.enabled ? '禁用' : '启用'}
                    </button>

                    <button
                      onClick={() => void handleRemoveTask(task.id)}
                      title="删除任务"
                      style={{
                        padding: '5px 8px',
                        background: '#fef2f2',
                        color: '#dc2626',
                        border: '1px solid #fecaca',
                        borderRadius: '6px',
                        cursor: 'pointer',
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 任务执行 / AI 过滤结果预览区 */}
      {taskPreviewTitle && (
        <div
          style={{
            background: 'var(--color-surface)',
            borderRadius: '12px',
            padding: '18px 20px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
            <h4 style={{ fontSize: '15px', fontWeight: 600 }}>{taskPreviewTitle}</h4>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              {taskPreviewTaskId && (
                <button
                  onClick={() => handleJumpTaskToNotices(taskPreviewTaskId)}
                  style={{
                    padding: '5px 10px',
                    background: '#eff6ff',
                    color: '#1d4ed8',
                    border: '1px solid #bfdbfe',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  在标讯搜索库中查看 <ArrowRight size={12} />
                </button>
              )}
              <button
                onClick={() => {
                  setTaskPreviewTitle('');
                  setTaskPreviewItems([]);
                }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-secondary)' }}
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {taskPreviewItems.length === 0 ? (
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', textAlign: 'center', padding: '20px' }}>
              暂无匹配记录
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
                    style={{
                      padding: '12px 14px',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: '12px',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '4px' }}>
                        {renderNoticeTypeBadge(item.notice_type)}
                        {item.area && (
                          <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                            [{item.area}]
                          </span>
                        )}
                        {item.budget && (
                          <span style={{ fontSize: '11px', fontWeight: 700, color: '#b45309', background: '#fffbeb', padding: '1px 6px', borderRadius: '4px' }}>
                            {item.budget}
                          </span>
                        )}
                        {item.relevance_score > 0 && (
                          <span style={{ fontSize: '11px', fontWeight: 600, color: '#047857', background: '#ecfdf5', padding: '1px 6px', borderRadius: '4px' }}>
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
                          fontWeight: 500,
                          color: '#1d4ed8',
                        }}
                      >
                        {item.title}
                      </button>
                      <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '4px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                        {item.pub_date && <span>{item.pub_date}</span>}
                        {item.source && <span>来源：{item.source}</span>}
                        {item.purchaser && <span>采购人：{item.purchaser}</span>}
                      </div>
                      {reason && (
                        <div style={{ fontSize: '12px', color: '#475569', marginTop: '4px', background: '#f8fafc', padding: '4px 8px', borderRadius: '5px' }}>
                          AI 评估理由：{reason}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                      <button
                        onClick={() => void openNoticeDrawer(item)}
                        style={{
                          padding: '5px 9px',
                          background: '#f8fafc',
                          color: 'var(--color-text)',
                          border: '1px solid var(--color-border)',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '12px',
                        }}
                      >
                        详情
                      </button>
                      {item.id && (
                        <button
                          onClick={() => void handleConvertToProject(item, true)}
                          disabled={convertingId === item.id}
                          style={{
                            padding: '5px 10px',
                            background: 'var(--color-primary)',
                            color: '#ffffff',
                            border: 'none',
                            borderRadius: '6px',
                            cursor: convertingId === item.id ? 'not-allowed' : 'pointer',
                            fontSize: '12px',
                            fontWeight: 500,
                          }}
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
    const isConverting = Boolean(drawerNotice.id && convertingId === drawerNotice.id);

    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1000,
          display: 'flex',
          justifyContent: 'flex-end',
          background: 'rgba(15, 23, 42, 0.42)',
        }}
        onClick={() => setDrawerOpen(false)}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            width: 'min(780px, 94vw)',
            height: '100vh',
            background: 'var(--color-surface)',
            boxShadow: '-10px 0 32px rgba(15, 23, 42, 0.18)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* 抽屉固定头部 */}
          <div
            style={{
              padding: '18px 22px',
              borderBottom: '1px solid var(--color-border)',
              background: '#f8fafc',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                {drawerNotice.biz_net && (
                  <span
                    style={{
                      padding: '2px 9px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      fontWeight: 600,
                      background: '#e0f2fe',
                      color: '#0369a1',
                    }}
                  >
                    {drawerNotice.biz_net}
                  </span>
                )}
                {renderNoticeTypeBadge(drawerNotice.notice_type)}
                {drawerNotice.area && (
                  <span
                    style={{
                      padding: '2px 8px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      background: '#ffffff',
                      color: '#475569',
                      border: '1px solid var(--color-border)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '3px',
                    }}
                  >
                    <MapPin size={10} /> {drawerNotice.area}
                  </span>
                )}
              </div>
              <button
                onClick={() => setDrawerOpen(false)}
                style={{
                  padding: '5px',
                  borderRadius: '6px',
                  border: '1px solid var(--color-border)',
                  background: '#ffffff',
                  cursor: 'pointer',
                  color: 'var(--color-text-secondary)',
                }}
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
                  fontSize: '11px',
                  color: 'var(--color-text-secondary)',
                }}
              >
                <Hash size={11} />
                <span>标题清洗 MD5 指纹：</span>
                <code
                  style={{
                    background: '#ffffff',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    border: '1px solid var(--color-border)',
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                    color: '#334155',
                  }}
                >
                  {drawerNotice.content_id}
                </code>
                <button
                  onClick={() => void handleCopyFingerprint(drawerNotice.content_id)}
                  style={{
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    color: copiedFingerprint ? '#059669' : '#64748b',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '2px',
                    fontSize: '11px',
                  }}
                >
                  {copiedFingerprint ? <Check size={12} /> : <Copy size={12} />}
                  {copiedFingerprint ? '已复制' : '复制'}
                </button>
              </div>
            )}

            {/* 抽屉头部主操作栏 */}
            <div
              style={{
                marginTop: '14px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <button
                  onClick={() => void handleConvertToProject(drawerNotice, downloadAnnexOnConvert)}
                  disabled={isConverting || !drawerNotice.id}
                  style={{
                    padding: '8px 16px',
                    background: isConverting || !drawerNotice.id ? '#94a3b8' : 'var(--color-primary)',
                    color: '#ffffff',
                    border: 'none',
                    borderRadius: '8px',
                    cursor: isConverting || !drawerNotice.id ? 'not-allowed' : 'pointer',
                    fontSize: '13px',
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  {isConverting ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <FolderPlus size={14} />
                  )}
                  {isConverting ? '正在立项并解析...' : '转为投标项目并进入招标解读'}
                </button>

                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={downloadAnnexOnConvert}
                    onChange={(e) => setDownloadAnnexOnConvert(e.target.checked)}
                  />
                  同步下载公开附件
                </label>
              </div>

              {drawerNotice.id && (
                <button
                  onClick={() => (isEditingNotice ? setIsEditingNotice(false) : handleStartEditNotice())}
                  style={{
                    padding: '7px 12px',
                    background: isEditingNotice ? '#eff6ff' : '#ffffff',
                    color: isEditingNotice ? '#1d4ed8' : 'var(--color-text)',
                    border: `1px solid ${isEditingNotice ? '#93c5fd' : 'var(--color-border)'}`,
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  <Edit3 size={13} /> {isEditingNotice ? '取消编辑' : '编辑整理字段'}
                </button>
              )}
            </div>
          </div>

          {/* 抽屉滚动内容区 */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
            {drawerLoading && (
              <div
                style={{
                  padding: '10px 14px',
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  borderRadius: '8px',
                  fontSize: '12px',
                  color: '#1d4ed8',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                正在加载完整清洗正文与结构化元数据...
              </div>
            )}

            {/* 内联字段修正模式 */}
            {isEditingNotice && (
              <div
                style={{
                  padding: '16px',
                  background: '#f8fafc',
                  border: '1px solid #93c5fd',
                  borderRadius: '10px',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 700, color: '#1e3a8a', marginBottom: '12px' }}>
                  人工修正结构化字段
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      公告类型
                    </label>
                    <select
                      value={editForm.notice_type || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, notice_type: e.target.value }))}
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    >
                      {(catalog?.notice_types || ['招标公告', '采购公告', '中标公告', '更正公告', '流标公告']).map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      省份地区
                    </label>
                    <select
                      value={editForm.area || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, area: e.target.value }))}
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    >
                      {(catalog?.provinces || ['全国']).map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      预算 / 控制价
                    </label>
                    <input
                      type="text"
                      value={editForm.budget || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, budget: e.target.value }))}
                      placeholder="如：580万元"
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      投标 / 响应截止时间
                    </label>
                    <input
                      type="text"
                      value={editForm.tender_end_time || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, tender_end_time: e.target.value }))}
                      placeholder="如：2026-12-10 09:30"
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      采购人
                    </label>
                    <input
                      type="text"
                      value={editForm.purchaser || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, purchaser: e.target.value }))}
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      代理机构
                    </label>
                    <input
                      type="text"
                      value={editForm.agency || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, agency: e.target.value }))}
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      项目编号
                    </label>
                    <input
                      type="text"
                      value={editForm.project_code || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, project_code: e.target.value }))}
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '11px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '3px' }}>
                      采购方式
                    </label>
                    <input
                      type="text"
                      value={editForm.purchase_method || ''}
                      onChange={(e) => setEditForm((f) => ({ ...f, purchase_method: e.target.value }))}
                      placeholder="公开招标 / 竞争性磋商"
                      style={{ width: '100%', padding: '6px 8px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '12px', background: '#ffffff' }}
                    />
                  </div>
                </div>
                <div style={{ marginTop: '12px', display: 'flex', gap: '8px' }}>
                  <button
                    onClick={() => void handleSaveNoticeEdit()}
                    disabled={savingNoticeEdit}
                    style={{
                      padding: '6px 14px',
                      background: '#059669',
                      color: '#ffffff',
                      border: 'none',
                      borderRadius: '6px',
                      cursor: savingNoticeEdit ? 'not-allowed' : 'pointer',
                      fontSize: '12px',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                    }}
                  >
                    {savingNoticeEdit ? (
                      <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Check size={12} />
                    )}
                    保存修正
                  </button>
                  <button
                    onClick={() => setIsEditingNotice(false)}
                    style={{
                      padding: '6px 12px',
                      background: '#ffffff',
                      color: 'var(--color-text)',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '12px',
                    }}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {/* 分区 1：基础溯源信息 */}
            <section>
              <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text)', marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Globe size={14} color="#1a56db" /> 基础溯源信息
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                  gap: '8px 16px',
                  padding: '12px 14px',
                  background: '#f8fafc',
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  fontSize: '12px',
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
                  <span style={{ color: 'var(--color-text)' }}>{drawerNotice.pub_date || '—'}</span>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>项目编号：</span>
                  <span style={{ color: 'var(--color-text)', fontFamily: 'ui-monospace, monospace' }}>
                    {drawerNotice.project_code || '—'}
                  </span>
                </div>
                <div>
                  <span style={{ color: 'var(--color-text-secondary)' }}>原文链接：</span>
                  <a
                    href={drawerNotice.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: 'var(--color-primary)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: '3px' }}
                  >
                    打开原公告 <ExternalLink size={11} />
                  </a>
                </div>
              </div>
            </section>

            {/* 分区 2：商务核心要素（6 级漏斗提取） */}
            <section>
              <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text)', marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Briefcase size={14} color="#d97706" /> 商务核心要素（6 级漏斗提取）
              </div>
              <div
                style={{
                  padding: '14px',
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  background: '#ffffff',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                {/* 预算/控制价强调卡片 */}
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '8px',
                    background: drawerNotice.budget
                      ? 'linear-gradient(135deg, #fffbeb, #fef3c7)'
                      : '#f8fafc',
                    border: `1px solid ${drawerNotice.budget ? '#fcd34d' : 'var(--color-border)'}`,
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '11px', color: drawerNotice.budget ? '#92400e' : 'var(--color-text-secondary)' }}>
                      预算 / 控制价
                      {drawerNotice.budget_label ? `（命中级别：${drawerNotice.budget_label}）` : ''}
                    </div>
                    <div
                      style={{
                        fontSize: '20px',
                        fontWeight: 800,
                        color: drawerNotice.budget ? '#b45309' : '#94a3b8',
                        marginTop: '2px',
                      }}
                    >
                      {drawerNotice.budget || '未披露'}
                    </div>
                    {budgetRaw && budgetRaw !== drawerNotice.budget && (
                      <div style={{ fontSize: '11px', color: '#92400e', marginTop: '2px' }}>
                        原文片段：{budgetRaw}
                      </div>
                    )}
                  </div>
                  {budgetWan !== null && (
                    <span
                      style={{
                        padding: '4px 10px',
                        borderRadius: '999px',
                        fontSize: '12px',
                        fontWeight: 600,
                        background: '#ffffff',
                        color: '#b45309',
                        border: '1px solid #fde68a',
                      }}
                    >
                      折合 {budgetWan} 万元
                    </span>
                  )}
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px 16px', fontSize: '12px' }}>
                  <div>
                    <div style={{ color: 'var(--color-text-secondary)', marginBottom: '2px' }}>采购人</div>
                    <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>{drawerNotice.purchaser || '—'}</div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--color-text-secondary)', marginBottom: '2px' }}>代理机构</div>
                    <div style={{ fontWeight: 500, color: 'var(--color-text)' }}>{drawerNotice.agency || '—'}</div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--color-text-secondary)', marginBottom: '2px' }}>采购方式</div>
                    <div style={{ fontWeight: 500, color: 'var(--color-text)' }}>{drawerNotice.purchase_method || '—'}</div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--color-text-secondary)', marginBottom: '2px' }}>投标 / 响应截止时间</div>
                    <div style={{ fontWeight: 600, color: drawerNotice.tender_end_time ? '#b91c1c' : 'var(--color-text)' }}>
                      {drawerNotice.tender_end_time || '—'}
                    </div>
                  </div>
                  {(drawerNotice.winning_bidder || drawerNotice.winning_amount) && (
                    <>
                      <div>
                        <div style={{ color: 'var(--color-text-secondary)', marginBottom: '2px' }}>中标 / 成交人</div>
                        <div style={{ fontWeight: 600, color: '#047857' }}>{drawerNotice.winning_bidder || '—'}</div>
                      </div>
                      <div>
                        <div style={{ color: 'var(--color-text-secondary)', marginBottom: '2px' }}>中标 / 成交金额</div>
                        <div style={{ fontWeight: 700, color: '#047857' }}>{drawerNotice.winning_amount || '—'}</div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </section>

            {/* 分区 3：防错配联系人列表（50 字符邻近窗口配对） */}
            <section>
              <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text)', marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Phone size={14} color="#059669" /> 防错配联系人列表（50 字符邻近窗口配对）
              </div>
              {drawerNotice.contacts && drawerNotice.contacts.length > 0 ? (
                <div style={{ border: '1px solid var(--color-border)', borderRadius: '8px', overflow: 'hidden' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)' }}>
                        <th style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                          角色
                        </th>
                        <th style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                          姓名
                        </th>
                        <th style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                          联系电话
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {drawerNotice.contacts.map((c, idx) => (
                        <tr
                          key={idx}
                          style={{
                            borderBottom:
                              idx < drawerNotice.contacts.length - 1 ? '1px solid var(--color-border)' : 'none',
                          }}
                        >
                          <td style={{ padding: '8px 12px', color: 'var(--color-text-secondary)' }}>
                            {c.role || '联系人'}
                          </td>
                          <td style={{ padding: '8px 12px', fontWeight: 600, color: 'var(--color-text)' }}>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                              <User size={12} color="#64748b" /> {c.name || '—'}
                            </span>
                          </td>
                          <td style={{ padding: '8px 12px', fontFamily: 'ui-monospace, monospace', color: '#047857', fontWeight: 600 }}>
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
                    background: '#f8fafc',
                    borderRadius: '8px',
                    border: '1px solid var(--color-border)',
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                  }}
                >
                  暂未从正文中提取到明确配对的联系人信息
                </div>
              )}
            </section>

            {/* 分区 4：公开附件清单 */}
            <section>
              <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text)', marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Paperclip size={14} color="#4338ca" /> 公开附件清单
              </div>
              {drawerNotice.file_urls.length > 0 || annexNames.length > 0 ? (
                <div
                  style={{
                    padding: '12px 14px',
                    background: '#f8fafc',
                    borderRadius: '8px',
                    border: '1px solid var(--color-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  {drawerNotice.file_urls.map((fileUrl, idx) => (
                    <a
                      key={`url-${idx}`}
                      href={fileUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '7px 10px',
                        background: '#ffffff',
                        border: '1px solid var(--color-border)',
                        borderRadius: '6px',
                        textDecoration: 'none',
                        color: 'var(--color-primary)',
                        fontSize: '12px',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        <Download size={13} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {extractFilenameFromUrl(fileUrl)}
                        </span>
                      </span>
                      <ExternalLink size={12} style={{ flexShrink: 0 }} />
                    </a>
                  ))}
                  {annexNames.length > 0 && (
                    <div style={{ marginTop: drawerNotice.file_urls.length > 0 ? '4px' : 0 }}>
                      <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginBottom: '4px' }}>
                        正文提及附件文件名：
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {annexNames.map((name, idx) => (
                          <span
                            key={`name-${idx}`}
                            style={{
                              padding: '3px 8px',
                              borderRadius: '6px',
                              fontSize: '11px',
                              background: '#eef2ff',
                              color: '#3730a3',
                              border: '1px solid #c7d2fe',
                            }}
                          >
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
                    background: '#f8fafc',
                    borderRadius: '8px',
                    border: '1px solid var(--color-border)',
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                  }}
                >
                  未检测到公开下载附件链接
                </div>
              )}
            </section>

            {/* 分区 5：清洗后公告正文 */}
            <section>
              <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--color-text)', marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <FileText size={14} color="#334155" /> 清洗后公告正文
              </div>
              <div
                style={{
                  padding: '14px 16px',
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  background: '#ffffff',
                }}
              >
                {renderCleanedNoticeContent(drawerNotice.content || drawerNotice.brief_text || '')}
              </div>
            </section>
          </div>
        </div>
      </div>
    );
  };

  // ========== 人工补录公告弹窗 ==========
  const renderManualModal = () => {
    if (!manualModalOpen) return null;
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 1100,
          background: 'rgba(15, 23, 42, 0.48)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px',
        }}
        onClick={() => setManualModalOpen(false)}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            width: 'min(640px, 95vw)',
            maxHeight: '90vh',
            overflowY: 'auto',
            background: 'var(--color-surface)',
            borderRadius: '14px',
            border: '1px solid var(--color-border)',
            boxShadow: '0 20px 50px rgba(15, 23, 42, 0.25)',
            padding: '22px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
            <div>
              <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)' }}>
                人工补录招投标公告
              </h3>
              <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                录入公告正文后，后端将自动运行 6 级预算漏斗、采购人、截止时间与防错配联系人提取引擎
              </p>
            </div>
            <button
              onClick={() => setManualModalOpen(false)}
              style={{
                padding: '5px',
                border: '1px solid var(--color-border)',
                borderRadius: '6px',
                background: '#ffffff',
                cursor: 'pointer',
                color: 'var(--color-text-secondary)',
              }}
            >
              <X size={16} />
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                公告标题 *
              </label>
              <input
                type="text"
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
                placeholder="例如：XX 省电力公司 2026 年数字化变电站改造公开招标公告"
                style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '13px' }}
              />
            </div>

            <div>
              <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                原文链接 *
              </label>
              <input
                type="url"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                placeholder="https://..."
                style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '13px' }}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                  来源平台
                </label>
                <select
                  value={manualSourceId}
                  onChange={(e) => setManualSourceId(e.target.value)}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '13px', background: '#ffffff' }}
                >
                  <option value="custom">自定义来源</option>
                  {(catalog?.sources || []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}（{s.net_name}）
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                  发布日期
                </label>
                <input
                  type="date"
                  value={manualPubDate}
                  onChange={(e) => setManualPubDate(e.target.value)}
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '13px' }}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: manualSourceId === 'custom' ? '1fr 1fr' : '1fr', gap: '10px' }}>
              {manualSourceId === 'custom' && (
                <div>
                  <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                    自定义来源名称
                  </label>
                  <input
                    type="text"
                    value={manualCustomSource}
                    onChange={(e) => setManualCustomSource(e.target.value)}
                    placeholder="如：某某市公共资源交易中心"
                    style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '13px' }}
                  />
                </div>
              )}
              <div>
                <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                  项目编号（可选，正文含编号时也可自动提取）
                </label>
                <input
                  type="text"
                  value={manualProjectCode}
                  onChange={(e) => setManualProjectCode(e.target.value)}
                  placeholder="如：CG-2026-0018"
                  style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '13px' }}
                />
              </div>
            </div>

            <div>
              <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', display: 'block', marginBottom: '4px' }}>
                公告正文内容（推荐粘贴全文以触发 6 级结构化提取）
              </label>
              <textarea
                rows={7}
                value={manualContent}
                onChange={(e) => setManualContent(e.target.value)}
                placeholder="粘贴招标公告全文（包含预算金额/最高限价、采购人、代理机构、投标截止时间、项目联系人及电话等）..."
                style={{
                  width: '100%',
                  padding: '9px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  fontSize: '13px',
                  lineHeight: 1.55,
                  resize: 'vertical',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' }}>
              <button
                onClick={() => setManualModalOpen(false)}
                style={{
                  padding: '8px 16px',
                  background: 'var(--color-surface)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px',
                }}
              >
                取消
              </button>
              <button
                onClick={() => void handleSubmitManualNotice()}
                disabled={manualSubmitting}
                style={{
                  padding: '8px 18px',
                  background: manualSubmitting ? '#94a3b8' : '#059669',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: manualSubmitting ? 'not-allowed' : 'pointer',
                  fontSize: '13px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                {manualSubmitting && (
                  <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                )}
                {manualSubmitting ? '提取入库中...' : '提交并自动结构化提取'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  // ========== 页面主结构 ==========
  return (
    <div className="page-fade-in">
      {/* 页面头部 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          flexWrap: 'wrap',
          gap: '12px',
          marginBottom: '22px',
        }}
      >
        <div>
          <h2 style={{ fontSize: '24px', fontWeight: 700, color: 'var(--color-text)' }}>
            招投标标讯与六张网采集中心
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
            六张网多源深网采集 · 6 级预算与防错配联系人结构化检索 · 今日商机监控 · 一键立项招标解读
          </p>
        </div>

        {catalog && (
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span
              style={{
                padding: '5px 10px',
                borderRadius: '8px',
                fontSize: '12px',
                background: 'var(--color-surface)',
                border: '1px solid var(--color-border)',
                color: 'var(--color-text-secondary)',
              }}
            >
              已接入 <strong style={{ color: 'var(--color-text)' }}>{catalog.nets.length}</strong> 张网 /{' '}
              <strong style={{ color: 'var(--color-text)' }}>{catalog.sources.length}</strong> 个官方源头
            </span>
            <span
              style={{
                padding: '5px 10px',
                borderRadius: '8px',
                fontSize: '12px',
                background: catalog.browser?.available ? '#ecfdf5' : '#f8fafc',
                border: `1px solid ${catalog.browser?.available ? '#a7f3d0' : 'var(--color-border)'}`,
                color: catalog.browser?.available ? '#047857' : 'var(--color-text-secondary)',
              }}
            >
              {catalog.browser?.available ? '动态渲染引擎就绪' : 'HTTP 直采模式'}
            </span>
          </div>
        )}
      </div>

      {/* 全局提示与报错 */}
      {toastMsg && (
        <div
          style={{
            marginBottom: '14px',
            padding: '10px 14px',
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            borderRadius: '8px',
            color: '#065f46',
            fontSize: '13px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <CheckCircle2 size={15} /> {toastMsg}
          </span>
          <button
            onClick={() => setToastMsg('')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#065f46' }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {error && (
        <div
          style={{
            marginBottom: '14px',
            padding: '10px 14px',
            background: '#fef2f2',
            border: '1px solid #fecaca',
            borderRadius: '8px',
            color: '#dc2626',
            fontSize: '13px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <AlertTriangle size={15} /> {error}
          </span>
          <button
            onClick={() => setError('')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626' }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 四大核心标签页导航 */}
      <div style={{ display: 'flex', gap: '8px', marginBottom: '18px', flexWrap: 'wrap' }}>
        {(
          [
            {
              key: 'notices' as NewsTab,
              label: `标讯搜索库 (${noticesTotal})`,
              icon: <Search size={14} />,
            },
            {
              key: 'crawler' as NewsTab,
              label: `六张网采集台 (${catalog?.sources.length || 16})`,
              icon: <Globe size={14} />,
            },
            {
              key: 'today-hot' as NewsTab,
              label: `今日热点/商机 (${hotStats.total})`,
              icon: <TrendingUp size={14} />,
            },
            {
              key: 'tasks' as NewsTab,
              label: `定时监控任务 (${tasks.length})`,
              icon: <Bell size={14} />,
            },
          ] as const
        ).map((tab) => {
          const active = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              style={{
                padding: '8px 16px',
                background: active ? 'var(--color-primary)' : 'var(--color-surface)',
                color: active ? '#ffffff' : 'var(--color-text)',
                border: `1px solid ${active ? 'var(--color-primary)' : 'var(--color-border)'}`,
                borderRadius: '8px',
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: active ? 600 : 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              {tab.icon} {tab.label}
            </button>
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
    </div>
  );
}
