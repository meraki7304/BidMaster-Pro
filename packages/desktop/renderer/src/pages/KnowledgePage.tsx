import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  BookOpen,
  Building2,
  FileImage,
  Compass,
  Plus,
  Trash2,
  Upload,
  Search,
  FileText,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  RefreshCw,
  ArrowRight,
  FolderOpen,
  X,
  Lock,
  ChevronDown,
  ChevronUp,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import api, {
  knowledgeApi,
  llmApi,
  tasksApi,
  getApiErrorMessage,
  type BackgroundTaskResponse,
  type EmbeddingConfigResponse,
  type KnowledgeBaseItem,
  type KnowledgeSearchResult,
} from '../services/api';
import {
  companyApi,
  FALLBACK_PLACEHOLDER_SPECS,
  FALLBACK_STANDARD_ASSET_SLOTS,
  parseKnowledgeSearchParams,
  type AssetSlotMeta,
  type CompanyProfile,
  type KnowledgeTab,
  type PlaceholderSpec,
} from '../services/companyApi';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { hasPermission } from '../utils/permissions';
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import CompanyProfilePanel from '../components/company/CompanyProfilePanel';
import CompanyAssetsPanel from '../components/company/CompanyAssetsPanel';
import { useResponsive } from '../hooks/useResponsive';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertAction, AlertClose, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemButton } from '@/components/ui/item';
import { Progress } from '@/components/ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.doc', '.txt', '.md', '.html'];

const QUICK_KB_SUGGESTIONS = ['公司资质与业绩库', '历史优秀标书库', '产品参数与技术手册'];
const QUICK_SEARCH_EXAMPLES = ['信息安全资质', '售后服务响应时间', '类似项目业绩'];

const KNOWLEDGE_UPLOAD_SNAPSHOT_KEY = 'knowledge:upload';
const KNOWLEDGE_UPLOAD_SESSION_KEY = 'bidmaster_kb_upload_queue_v1';
const UPLOAD_INTERRUPTED_BY_REFRESH_MSG = '页面刷新已中断，请重新选择上传';

const activeKbPollTaskIds = new Set<string>();
const activeLocalUploadItemIds = new Set<string>();

interface UploadQueueItem {
  id: string;
  fileName: string;
  fileSize: number;
  status: 'pending' | 'uploading' | 'success' | 'error';
  chunksAdded?: number;
  warnings?: string[];
  error?: string;
  taskId?: string;
  progress?: number;
  progressMessage?: string;
  elapsedSeconds?: number;
  cancelAllowed?: boolean;
}

interface KnowledgeUploadSnapshot {
  kbId?: string;
  uploading?: boolean;
  uploadQueue?: UploadQueueItem[];
  latestDocCountByKb?: Record<string, number>;
}

function reconcileInterruptedUploadQueue(
  queue: UploadQueueItem[],
  activeTaskId?: string | null,
): UploadQueueItem[] {
  return queue.map((q) => {
    if (q.status === 'pending' && !activeLocalUploadItemIds.has(q.id)) {
      return {
        ...q,
        status: 'error' as const,
        error: UPLOAD_INTERRUPTED_BY_REFRESH_MSG,
        progressMessage: UPLOAD_INTERRUPTED_BY_REFRESH_MSG,
      };
    }
    if (
      q.status === 'uploading' &&
      !q.taskId &&
      !activeLocalUploadItemIds.has(q.id) &&
      (!activeTaskId || q.taskId !== activeTaskId)
    ) {
      return {
        ...q,
        status: 'error' as const,
        error: UPLOAD_INTERRUPTED_BY_REFRESH_MSG,
        progressMessage: UPLOAD_INTERRUPTED_BY_REFRESH_MSG,
      };
    }
    return q;
  });
}

function persistKnowledgeUploadSnapshotToSession(snapshot: KnowledgeUploadSnapshot): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const queue = Array.isArray(snapshot.uploadQueue) ? snapshot.uploadQueue : [];
    const hasInFlightOrPending = queue.some((q) => q.status === 'uploading' || q.status === 'pending');
    if (hasInFlightOrPending) {
      window.sessionStorage.setItem(
        KNOWLEDGE_UPLOAD_SESSION_KEY,
        JSON.stringify({
          kbId: snapshot.kbId || '',
          uploading: Boolean(snapshot.uploading),
          uploadQueue: queue,
        }),
      );
    } else {
      window.sessionStorage.removeItem(KNOWLEDGE_UPLOAD_SESSION_KEY);
    }
  } catch {
    // 忽略受限存储环境
  }
}

function getOrHydrateKnowledgeUploadSnapshot(): KnowledgeUploadSnapshot | undefined {
  const existing = useTaskStore
    .getState()
    .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);
  if (existing && (existing.kbId || (Array.isArray(existing.uploadQueue) && existing.uploadQueue.length > 0))) {
    return existing;
  }
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return existing;
    const raw = window.sessionStorage.getItem(KNOWLEDGE_UPLOAD_SESSION_KEY);
    if (!raw) return existing;
    const parsed = JSON.parse(raw) as KnowledgeUploadSnapshot | null;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.uploadQueue)) {
      window.sessionStorage.removeItem(KNOWLEDGE_UPLOAD_SESSION_KEY);
      return existing;
    }
    const hydratedQueue = reconcileInterruptedUploadQueue(parsed.uploadQueue, null);
    const hasUploadingTask = hydratedQueue.some((q) => q.status === 'uploading' && Boolean(q.taskId));
    const hydrated: KnowledgeUploadSnapshot = {
      kbId: typeof parsed.kbId === 'string' ? parsed.kbId : '',
      uploading: hasUploadingTask,
      uploadQueue: hydratedQueue,
    };
    useTaskStore.getState().setPageSnapshot(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY, hydrated);
    persistKnowledgeUploadSnapshotToSession(hydrated);
    return hydrated;
  } catch {
    return existing;
  }
}

function patchKnowledgeUploadSnapshot(
  updater:
    | Partial<KnowledgeUploadSnapshot>
    | ((prev: KnowledgeUploadSnapshot) => KnowledgeUploadSnapshot),
) {
  useTaskStore.getState().setPageSnapshot(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY, (prev) => {
    const typedPrev = prev as KnowledgeUploadSnapshot;
    const next = typeof updater === 'function' ? updater(typedPrev) : { ...typedPrev, ...updater };
    persistKnowledgeUploadSnapshotToSession(next);
    return next;
  });
}

interface KbReindexState {
  kbId: string;
  /** 发起请求尚未返回时为空串，此时只用于禁用入口，不轮询 */
  taskId: string;
  progress: number;
  message: string;
  cancelAllowed: boolean;
}

interface KbReindexNotice {
  kbId: string;
  kind: 'success' | 'error';
  text: string;
}

interface KbDocumentItem {
  doc_name: string;
  chunks_count: number;
  uploaded_at?: string | null;
}

function normalizeKbDocuments(raw: unknown): KbDocumentItem[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? ((raw as { documents?: unknown; items?: unknown }).documents ??
        (raw as { items?: unknown }).items ??
        [])
      : [];
  if (!Array.isArray(list)) return [];
  const items: KbDocumentItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const docName = String(obj.doc_name ?? obj.filename ?? obj.source ?? obj.name ?? '').trim();
    if (!docName) continue;
    const chunksRaw = obj.chunks_count ?? obj.chunk_count ?? obj.chunks ?? obj.count ?? 0;
    const chunksCount = typeof chunksRaw === 'number' && Number.isFinite(chunksRaw) ? chunksRaw : Number(chunksRaw) || 0;
    const uploadedAt =
      typeof obj.uploaded_at === 'string'
        ? obj.uploaded_at
        : typeof obj.created_at === 'string'
          ? obj.created_at
          : null;
    items.push({ doc_name: docName, chunks_count: chunksCount, uploaded_at: uploadedAt });
  }
  return items;
}

function isIndexReindexError(msg?: string | null): boolean {
  if (!msg) return false;
  return /重建索引|维度.*不一致|索引.*不一致|模型.*不匹配|维度.*不匹配/i.test(msg);
}

function isEmbeddingConfigError(msg?: string | null): boolean {
  if (!msg) return false;
  if (isIndexReindexError(msg)) return false;
  return /embedding|向量|检索模型|密钥|api\s*key|未配置/i.test(msg);
}

function isScannedOrCertError(msg?: string | null): boolean {
  if (!msg) return false;
  return /扫描|资质证照库|未能提取到可检索文字/i.test(msg);
}

function suggestAssetSlotForFileName(fileName: string): { slot: string; label: string } | null {
  const name = (fileName || '').toLowerCase();
  if (/审计|财务|资产负债|利润表|现金流量/.test(name)) {
    return { slot: 'audit_report', label: '财务审计报告' };
  }
  if (/营业执照|工商执照/.test(name)) {
    return { slot: 'business_license', label: '营业执照' };
  }
  if (/完税|纳税|社保/.test(name)) {
    return { slot: 'tax_social_proof', label: '完税与社保证明' };
  }
  if (/信用/.test(name)) {
    return { slot: 'credit_report', label: '信用记录截图' };
  }
  if (/身份证/.test(name)) {
    return { slot: 'legal_rep_id_front', label: '身份证原件' };
  }
  return null;
}

async function pollKbUploadTaskInBackground(
  taskId: string,
  itemId: string,
  targetKbId: string,
): Promise<{ status: 'completed' | 'cancelled' | 'failed'; totalDocs?: number }> {
  if (activeKbPollTaskIds.has(taskId)) {
    return { status: 'completed' };
  }
  activeKbPollTaskIds.add(taskId);
  let consecutiveErrors = 0;
  try {
    while (true) {
      let task: BackgroundTaskResponse;
      try {
        const res = await tasksApi.get(taskId);
        consecutiveErrors = 0;
        task = res.data;
      } catch (err: unknown) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status === 401 || status === 403 || status === 404) {
          const errMsg =
            status === 404
              ? '上传任务已失效或被清理'
              : '登录状态已失效或暂无权限查询该入库任务，请重新登录';
          patchKnowledgeUploadSnapshot((prev) => ({
            ...prev,
            uploadQueue: (prev.uploadQueue || []).map((q) =>
              q.id === itemId || q.taskId === taskId
                ? { ...q, status: 'error', error: errMsg, progressMessage: errMsg }
                : q,
            ),
          }));
          return { status: 'failed' };
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 5) {
          const errMsg = getApiErrorMessage(err, '无法获取文档入库进度，请检查网络或服务状态');
          patchKnowledgeUploadSnapshot((prev) => ({
            ...prev,
            uploadQueue: (prev.uploadQueue || []).map((q) =>
              q.id === itemId || q.taskId === taskId
                ? { ...q, status: 'error', error: errMsg, progressMessage: errMsg }
                : q,
            ),
          }));
          return { status: 'failed' };
        }
        await new Promise((r) => window.setTimeout(r, 1200));
        continue;
      }

      if (task.status === 'pending' || task.status === 'running') {
        const pct = typeof task.progress === 'number' ? Math.max(0.05, Math.min(0.99, task.progress)) : 0.1;
        patchKnowledgeUploadSnapshot((prev) => ({
          ...prev,
          uploadQueue: (prev.uploadQueue || []).map((q) =>
            q.id === itemId || q.taskId === taskId
              ? {
                  ...q,
                  status: 'uploading',
                  taskId,
                  progress: pct,
                  progressMessage: task.progress_message || '正在解析并建立索引...',
                  elapsedSeconds: Math.max(0, Math.round(task.elapsed_seconds || 0)),
                  cancelAllowed: task.cancel_allowed !== false,
                }
              : q,
          ),
        }));
        await new Promise((r) => window.setTimeout(r, 800));
        continue;
      }

      useTaskStore.getState().markTaskConsumed(taskId);
      if (task.status === 'completed') {
        const result = (task.result || {}) as {
          chunks_added?: number;
          total_docs?: number;
          warnings?: string[];
        };
        const totalDocs = typeof result.total_docs === 'number' ? result.total_docs : undefined;
        patchKnowledgeUploadSnapshot((prev) => ({
          ...prev,
          uploadQueue: (prev.uploadQueue || []).map((q) =>
            q.id === itemId || q.taskId === taskId
              ? {
                  ...q,
                  status: 'success',
                  progress: 1,
                  progressMessage: '入库完成',
                  chunksAdded: result.chunks_added ?? 0,
                  warnings: Array.isArray(result.warnings) ? result.warnings : [],
                }
              : q,
          ),
          latestDocCountByKb:
            totalDocs !== undefined && targetKbId
              ? { ...(prev.latestDocCountByKb || {}), [targetKbId]: totalDocs }
              : prev.latestDocCountByKb,
        }));
        return { status: 'completed', totalDocs };
      }

      const isCancelled = task.status === 'cancelled';
      const errMsg = isCancelled ? '已取消入库' : task.error || '文档解析或向量入库失败';
      patchKnowledgeUploadSnapshot((prev) => ({
        ...prev,
        uploadQueue: (prev.uploadQueue || []).map((q) =>
          q.id === itemId || q.taskId === taskId
            ? {
                ...q,
                status: 'error',
                error: errMsg,
                progressMessage: errMsg,
              }
            : q,
        ),
      }));
      return { status: isCancelled ? 'cancelled' : 'failed' };
    }
  } finally {
    activeKbPollTaskIds.delete(taskId);
  }
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(iso?: string | null): string {
  if (!iso) return '刚刚创建';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function getFileExt(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

export default function KnowledgePage() {
  const { isMobile } = useResponsive();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const parsedQuery = useMemo(() => parseKnowledgeSearchParams(searchParams), [searchParams]);
  const activeTab = parsedQuery.tab;

  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);
  const canCreateKb = hasPermission(user, 'knowledge.create', authRequired);
  const canUploadKb = hasPermission(user, 'knowledge.upload', authRequired);
  const canDeleteKb = hasPermission(user, 'knowledge.delete', authRequired);
  const canManageLlm = hasPermission(user, 'settings.llm', authRequired);
  const isKbReadOnly = !canCreateKb && !canUploadKb && !canDeleteKb;
  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const generateStepAccess = getProjectWorkflowState(currentProject).getStep(2);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const initialUploadSnap = getOrHydrateKnowledgeUploadSnapshot();

  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseItem[]>([]);
  const [kbListLoaded, setKbListLoaded] = useState(false);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedKbId, setSelectedKbId] = useState<string>(initialUploadSnap?.kbId || '');
  const [suggestKbNotice, setSuggestKbNotice] = useState<string | null>(null);
  const lastAppliedSuggestKbRef = useRef<string>('');

  const [companyProfiles, setCompanyProfiles] = useState<CompanyProfile[]>([]);
  const [selectedCompanyProfileId, setSelectedCompanyProfileId] = useState<string>('');
  const [companyProfilesLoading, setCompanyProfilesLoading] = useState(false);
  const [companyProfilesError, setCompanyProfilesError] = useState<string | null>(null);
  const [companySlots, setCompanySlots] = useState<AssetSlotMeta[]>(FALLBACK_STANDARD_ASSET_SLOTS);
  const [companyPlaceholders, setCompanyPlaceholders] = useState<PlaceholderSpec[]>(
    FALLBACK_PLACEHOLDER_SPECS,
  );

  const [kbDocuments, setKbDocuments] = useState<KbDocumentItem[]>([]);
  const [kbDocsLoading, setKbDocsLoading] = useState(false);
  const [kbDocsError, setKbDocsError] = useState<string | null>(null);
  const [deleteDocConfirmName, setDeleteDocConfirmName] = useState<string>('');
  const [deletingDocName, setDeletingDocName] = useState<string>('');
  const kbDocsSeqRef = useRef(0);

  const [embeddingConfig, setEmbeddingConfig] = useState<EmbeddingConfigResponse | null>(null);

  const [reindexState, setReindexState] = useState<KbReindexState | null>(null);
  const [reindexConfirmKbId, setReindexConfirmKbId] = useState<string>('');
  const [reindexNotice, setReindexNotice] = useState<KbReindexNotice | null>(null);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newKbName, setNewKbName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [deleteConfirmId, setDeleteConfirmId] = useState<string>('');
  const [deletingId, setDeletingId] = useState<string>('');

  const [isDragging, setIsDragging] = useState(false);
  const uploadSnapshot = useTaskStore(
    (s) => s.pageSnapshots[KNOWLEDGE_UPLOAD_SNAPSHOT_KEY] as KnowledgeUploadSnapshot | undefined,
  );
  const uploading = Boolean(uploadSnapshot?.uploading);
  const uploadQueue: UploadQueueItem[] = Array.isArray(uploadSnapshot?.uploadQueue)
    ? uploadSnapshot.uploadQueue
    : [];
  const uploadTargetKbId = uploadSnapshot?.kbId || '';
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateUploadSnapshot = useCallback(
    (
      updater:
        | Partial<KnowledgeUploadSnapshot>
        | ((prev: KnowledgeUploadSnapshot) => KnowledgeUploadSnapshot),
    ) => {
      patchKnowledgeUploadSnapshot(updater);
    },
    [],
  );

  // 后台串行入库每完成一个文件时，实时把最新切片数同步到左侧知识库列表
  useEffect(() => {
    const counts = uploadSnapshot?.latestDocCountByKb;
    if (!counts) return;
    setKnowledgeBases((prev) => {
      let changed = false;
      const next = prev.map((kb) => {
        const latest = counts[kb.id];
        if (typeof latest === 'number' && latest !== kb.doc_count) {
          changed = true;
          return { ...kb, doc_count: latest };
        }
        return kb;
      });
      return changed ? next : prev;
    });
  }, [uploadSnapshot?.latestDocCountByKb]);

  const [searchQuery, setSearchQuery] = useState('');
  const [topK, setTopK] = useState<number>(5);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchNeedsReindex, setSearchNeedsReindex] = useState(false);
  const [searchResults, setSearchResults] = useState<KnowledgeSearchResult[] | null>(null);
  const [kbFilter, setKbFilter] = useState('');
  const [kbSidebarCollapsed, setKbSidebarCollapsed] = useState<boolean>(() => isMobile);
  const prevIsMobileRef = useRef(isMobile);
  useEffect(() => {
    if (prevIsMobileRef.current !== isMobile) {
      setKbSidebarCollapsed(isMobile);
      prevIsMobileRef.current = isMobile;
    }
  }, [isMobile]);
  const [showSearchTest, setShowSearchTest] = useState<boolean>(() => !canUploadKb);

  useEffect(() => {
    if (!canUploadKb) {
      setShowSearchTest(true);
    }
  }, [canUploadKb]);

  const selectedKb = knowledgeBases.find((kb) => kb.id === selectedKbId) || null;
  const filteredKnowledgeBases = useMemo(() => {
    const keyword = kbFilter.trim().toLowerCase();
    if (!keyword) return knowledgeBases;
    return knowledgeBases.filter((kb) => kb.name.toLowerCase().includes(keyword));
  }, [knowledgeBases, kbFilter]);

  const needsEmbeddingKey = embeddingConfig !== null && !embeddingConfig.has_api_key;
  const currentEmbeddingModel = embeddingConfig?.model || '';
  const reindexingSelectedKb = Boolean(selectedKb && reindexState?.kbId === selectedKb.id);
  const reindexPct = Math.max(2, Math.min(99, Math.round((reindexState?.progress ?? 0) * 100)));
  const selectedKbIndexStale = Boolean(
    selectedKb &&
      selectedKb.doc_count > 0 &&
      selectedKb.embedding_model &&
      currentEmbeddingModel &&
      selectedKb.embedding_model !== currentEmbeddingModel,
  );
  const uploadBlocked = uploading || reindexingSelectedKb || selectedKbIndexStale;
  const reindexStartBlocked = Boolean(reindexState || uploading || needsEmbeddingKey || deletingId || deletingDocName);

  const loadKnowledgeBases = useCallback(async (preferredId?: string) => {
    setListLoading(true);
    setListError(null);
    try {
      const res = await knowledgeApi.list();
      const list = res.data.knowledge_bases || [];
      setKnowledgeBases(list);
      setSelectedKbId((prev) => {
        if (preferredId && list.some((kb) => kb.id === preferredId)) {
          return preferredId;
        }
        if (prev && list.some((kb) => kb.id === prev)) {
          return prev;
        }
        return list[0]?.id || '';
      });
    } catch (err: unknown) {
      setListError(getApiErrorMessage(err, '加载知识库列表失败'));
    } finally {
      setKbListLoaded(true);
      setListLoading(false);
    }
  }, []);

  const loadCompanyMeta = useCallback(async () => {
    try {
      const meta = await companyApi.getMeta();
      if (meta.slots.length > 0) setCompanySlots(meta.slots);
      if (meta.placeholders.length > 0) setCompanyPlaceholders(meta.placeholders);
    } catch {
      // 回退到内置标准槽位与占位符配置
    }
  }, []);

  const loadCompanyProfiles = useCallback(async (preferredId?: string) => {
    setCompanyProfilesLoading(true);
    setCompanyProfilesError(null);
    try {
      const res = await companyApi.listProfiles();
      const list = Array.isArray(res.data?.profiles) ? res.data.profiles : [];
      const defaultId = res.data?.default_profile_id || list.find((p) => p.is_default)?.id || '';
      setCompanyProfiles(list);
      setSelectedCompanyProfileId((prev) => {
        if (preferredId && list.some((p) => p.id === preferredId)) return preferredId;
        if (prev && list.some((p) => p.id === prev)) return prev;
        if (defaultId && list.some((p) => p.id === defaultId)) return defaultId;
        return list[0]?.id || '';
      });
    } catch (err: unknown) {
      setCompanyProfilesError(getApiErrorMessage(err, '加载企业档案列表失败'));
    } finally {
      setCompanyProfilesLoading(false);
    }
  }, []);

  const loadKbDocuments = useCallback(async (kbId: string) => {
    const seq = ++kbDocsSeqRef.current;
    if (!kbId) {
      setKbDocuments([]);
      setKbDocsError(null);
      setKbDocsLoading(false);
      return;
    }
    setKbDocsLoading(true);
    setKbDocsError(null);
    try {
      const res = await api.get(`/knowledge/${encodeURIComponent(kbId)}/documents`);
      if (seq !== kbDocsSeqRef.current || !mountedRef.current) return;
      setKbDocuments(normalizeKbDocuments(res.data));
    } catch (err: unknown) {
      if (seq !== kbDocsSeqRef.current || !mountedRef.current) return;
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 404) {
        setKbDocuments([]);
        setKbDocsError(null);
      } else {
        setKbDocsError(getApiErrorMessage(err, '加载已收录文档清单失败'));
      }
    } finally {
      if (seq === kbDocsSeqRef.current && mountedRef.current) {
        setKbDocsLoading(false);
      }
    }
  }, []);

  const handleDeleteKbDocument = async (kbId: string, docName: string) => {
    if (!canDeleteKb || !kbId || !docName || deletingDocName || reindexState?.kbId === kbId) return;
    setDeletingDocName(docName);
    setKbDocsError(null);
    try {
      const res = await api.delete(`/knowledge/${encodeURIComponent(kbId)}/documents`, {
        params: { doc_name: docName },
      });
      setDeleteDocConfirmName('');
      const body = (res.data || {}) as { total_docs?: number; doc_count?: number };
      const nextCount =
        typeof body.total_docs === 'number'
          ? body.total_docs
          : typeof body.doc_count === 'number'
            ? body.doc_count
            : undefined;
      if (typeof nextCount === 'number') {
        setKnowledgeBases((prev) =>
          prev.map((kb) => (kb.id === kbId ? { ...kb, doc_count: nextCount } : kb)),
        );
      }
      await Promise.all([loadKbDocuments(kbId), loadKnowledgeBases(kbId)]);
    } catch (err: unknown) {
      setKbDocsError(getApiErrorMessage(err, `删除文档「${docName}」失败`));
    } finally {
      if (mountedRef.current) {
        setDeletingDocName('');
      }
    }
  };

  const selectedKbCollection = selectedKb?.collection_name;
  useEffect(() => {
    setDeleteDocConfirmName('');
    if (selectedKbId) {
      void loadKbDocuments(selectedKbId);
    } else {
      setKbDocuments([]);
      setKbDocsError(null);
    }
  }, [selectedKbId, selectedKbCollection, loadKbDocuments]);

  // 当后台上传使当前选中知识库段落数变化时，自动刷新已收录文档清单
  const selectedKbLatestDocCount = selectedKbId ? uploadSnapshot?.latestDocCountByKb?.[selectedKbId] : undefined;
  useEffect(() => {
    if (selectedKbId && typeof selectedKbLatestDocCount === 'number') {
      void loadKbDocuments(selectedKbId);
    }
  }, [selectedKbId, selectedKbLatestDocCount, loadKbDocuments]);

  const loadEmbeddingConfig = useCallback(async () => {
    try {
      const res = await llmApi.getEmbeddingConfig();
      setEmbeddingConfig(res.data);
    } catch {
      // Embedding 配置接口不可用时不阻塞知识库浏览
    }
  }, []);

  // 重新进入页面时接回仍在后台运行的索引重建任务
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await tasksApi.list({ task_types: ['kb_reindex'], projectless_only: true });
        const activeTask = res.data?.active_task;
        const kbId = typeof activeTask?.meta?.kb_id === 'string' ? activeTask.meta.kb_id : '';
        if (cancelled || !activeTask?.task_id || !kbId) return;
        setReindexState((prev) => prev ?? {
          kbId,
          taskId: activeTask.task_id,
          progress: activeTask.progress ?? 0.02,
          message: activeTask.progress_message || '正在重建知识库索引...',
          cancelAllowed: activeTask.cancel_allowed !== false,
        });
      } catch {
        // 忽略任务探测异常
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 轮询索引重建进度，结束后刷新知识库列表并给出结果
  const reindexTaskId = reindexState?.taskId || '';
  const reindexKbId = reindexState?.kbId || '';
  useEffect(() => {
    if (!reindexTaskId) return;
    let stopped = false;
    let timer: number | undefined;
    let consecutiveErrors = 0;

    const finish = (kind: KbReindexNotice['kind'], text: string) => {
      useTaskStore.getState().markTaskConsumed(reindexTaskId);
      setReindexState(null);
      setReindexNotice({ kbId: reindexKbId, kind, text });
      void loadKnowledgeBases();
    };

    const tick = async () => {
      try {
        const { data: task } = await tasksApi.get(reindexTaskId);
        if (stopped) return;
        consecutiveErrors = 0;
        if (task.status === 'pending' || task.status === 'running') {
          setReindexState((prev) =>
            prev && prev.taskId === reindexTaskId
              ? {
                  ...prev,
                  progress: typeof task.progress === 'number' ? task.progress : prev.progress,
                  message: task.progress_message || prev.message,
                  cancelAllowed: task.cancel_allowed !== false,
                }
              : prev,
          );
          timer = window.setTimeout(() => void tick(), 1000);
          return;
        }
        if (task.status === 'completed') {
          const result = (task.result || {}) as { chunks_reindexed?: number; embedding_model?: string };
          setSearchError(null);
          setSearchNeedsReindex(false);
          finish(
            'success',
            `索引重建完成：${result.chunks_reindexed ?? 0} 段资料已改用「${result.embedding_model || '当前检索模型'}」检索。`,
          );
        } else if (task.status === 'cancelled') {
          finish('error', '已取消索引重建，原索引保持不变。');
        } else {
          finish('error', `索引重建未完成：${task.error || '未知错误'}`);
        }
      } catch (err: unknown) {
        if (stopped) return;
        consecutiveErrors += 1;
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status === 401 || status === 403 || status === 404 || consecutiveErrors >= 5) {
          finish('error', getApiErrorMessage(err, '无法获取索引重建进度，请稍后刷新页面查看结果'));
          return;
        }
        timer = window.setTimeout(() => void tick(), 1500);
      }
    };

    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [reindexTaskId, reindexKbId, loadKnowledgeBases]);

  const handleStartReindex = async (kbId: string) => {
    if (!canUploadKb || reindexStartBlocked) return;
    setReindexConfirmKbId('');
    setReindexNotice(null);
    setReindexState({ kbId, taskId: '', progress: 0.02, message: '正在提交索引重建任务...', cancelAllowed: false });
    try {
      const res = await knowledgeApi.reindex(kbId);
      const taskId = res.data.task_id;
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'kb_reindex',
        status: 'running',
        progress: 0.02,
        progress_message: '正在重建知识库索引...',
        project_id: null,
        meta: { kb_id: kbId },
      });
      setReindexState({ kbId, taskId, progress: 0.02, message: '正在读取已收录资料...', cancelAllowed: true });
    } catch (err: unknown) {
      setReindexState(null);
      setReindexNotice({ kbId, kind: 'error', text: getApiErrorMessage(err, '发起索引重建失败') });
    }
  };

  const handleCancelReindex = () => {
    if (!reindexTaskId || !reindexState?.cancelAllowed) return;
    setReindexState((prev) => (prev ? { ...prev, message: '正在取消重建...' } : prev));
    // 取消请求失败时任务仍在运行，轮询会继续如实展示进度或最终结果
    void tasksApi.cancel(reindexTaskId).catch(() => undefined);
  };

  useEffect(() => {
    const preferredKbId = useTaskStore
      .getState()
      .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY)?.kbId;
    void loadKnowledgeBases(preferredKbId || undefined);
    void loadEmbeddingConfig();
    void loadCompanyMeta();
    void loadCompanyProfiles();

    const recoverKbUploadTask = async () => {
      try {
        const res = await tasksApi.list({
          task_types: ['kb_upload'],
          projectless_only: true,
        });
        const activeTask = res.data?.active_task;
        if (activeTask && activeTask.task_id) {
          const meta = (activeTask.meta || {}) as Record<string, unknown>;
          const kbId = typeof meta.kb_id === 'string' ? meta.kb_id : '';
          const fileName = typeof meta.filename === 'string' ? meta.filename : '后台文档入库任务';
          const recoveredItemId = `recovered-${activeTask.task_id}`;

          if (kbId && mountedRef.current) {
            setSelectedKbId(kbId);
          }
          patchKnowledgeUploadSnapshot((prev) => {
            const reconciledPrev = reconcileInterruptedUploadQueue(
              prev.uploadQueue || [],
              activeTask.task_id,
            );
            const existing = reconciledPrev.find((q) => q.taskId === activeTask.task_id);
            const nextQueue = existing
              ? reconciledPrev.map((q) =>
                  q.taskId === activeTask.task_id
                    ? {
                        ...q,
                        status: 'uploading' as const,
                        progress: Math.max(0.05, Math.min(0.99, activeTask.progress || 0.1)),
                        progressMessage: activeTask.progress_message || '正在解析并建立索引...',
                        elapsedSeconds: Math.max(0, Math.round(activeTask.elapsed_seconds || 0)),
                        cancelAllowed: activeTask.cancel_allowed !== false,
                      }
                    : q,
                )
              : [
                  {
                    id: recoveredItemId,
                    fileName,
                    fileSize: 0,
                    status: 'uploading' as const,
                    taskId: activeTask.task_id,
                    progress: Math.max(0.05, Math.min(0.99, activeTask.progress || 0.1)),
                    progressMessage: activeTask.progress_message || '正在解析并建立索引...',
                    elapsedSeconds: Math.max(0, Math.round(activeTask.elapsed_seconds || 0)),
                    cancelAllowed: activeTask.cancel_allowed !== false,
                  },
                  ...reconciledPrev,
                ];
            return {
              ...prev,
              kbId: kbId || prev.kbId,
              uploading: true,
              uploadQueue: nextQueue,
            };
          });

          if (!activeKbPollTaskIds.has(activeTask.task_id)) {
            const itemId =
              useTaskStore
                .getState()
                .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY)
                ?.uploadQueue?.find((q) => q.taskId === activeTask.task_id)?.id || recoveredItemId;
            void pollKbUploadTaskInBackground(activeTask.task_id, itemId, kbId).finally(() => {
              patchKnowledgeUploadSnapshot((prev) => ({
                ...prev,
                uploading: false,
                uploadQueue: reconcileInterruptedUploadQueue(prev.uploadQueue || [], null),
              }));
              if (mountedRef.current) {
                void loadKnowledgeBases(kbId || undefined);
              }
            });
          }
          return;
        }

        const latestTask = res.data?.latest_task;
        if (latestTask && latestTask.task_id && !useTaskStore.getState().isTaskConsumed(latestTask.task_id)) {
          useTaskStore.getState().markTaskConsumed(latestTask.task_id);
          const meta = (latestTask.meta || {}) as Record<string, unknown>;
          const kbId = typeof meta.kb_id === 'string' ? meta.kb_id : '';
          if (latestTask.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestTask.task_id);
              const result = (fullRes.data?.result || {}) as {
                chunks_added?: number;
                total_docs?: number;
                warnings?: string[];
              };
              const totalDocs = typeof result.total_docs === 'number' ? result.total_docs : undefined;
              patchKnowledgeUploadSnapshot((prev) => ({
                ...prev,
                uploading: false,
                uploadQueue: reconcileInterruptedUploadQueue(prev.uploadQueue || [], null).map((q) =>
                  q.taskId === latestTask.task_id
                    ? {
                        ...q,
                        status: 'success',
                        progress: 1,
                        progressMessage: '入库完成',
                        chunksAdded: result.chunks_added ?? q.chunksAdded ?? 0,
                        warnings: Array.isArray(result.warnings) ? result.warnings : q.warnings,
                      }
                    : q,
                ),
                latestDocCountByKb:
                  totalDocs !== undefined && kbId
                    ? { ...(prev.latestDocCountByKb || {}), [kbId]: totalDocs }
                    : prev.latestDocCountByKb,
              }));
              if (mountedRef.current) {
                void loadKnowledgeBases(kbId || undefined);
              }
              return;
            } catch {
              // 忽略终态拉取异常
            }
          } else if (latestTask.status === 'failed' || latestTask.status === 'cancelled') {
            const errMsg =
              latestTask.status === 'cancelled'
                ? '已取消入库'
                : latestTask.error || '文档解析或向量入库失败';
            patchKnowledgeUploadSnapshot((prev) => ({
              ...prev,
              uploading: false,
              uploadQueue: reconcileInterruptedUploadQueue(prev.uploadQueue || [], null).map((q) =>
                q.taskId === latestTask.task_id
                  ? {
                      ...q,
                      status: 'error',
                      error: errMsg,
                      progressMessage: errMsg,
                    }
                  : q,
              ),
            }));
            return;
          }
        }

        // 若后端无活跃任务且本地无轮询/批处理循环，清理遗留 uploading 态并将已丢失 File 句柄的 pending 项标为刷新中断
        if (activeKbPollTaskIds.size === 0 && activeLocalUploadItemIds.size === 0) {
          const snap = useTaskStore
            .getState()
            .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);
          const curQueue = Array.isArray(snap?.uploadQueue) ? snap.uploadQueue : [];
          const hasOrphaned = curQueue.some(
            (q) => q.status === 'pending' || q.status === 'uploading',
          );
          if (snap?.uploading || hasOrphaned) {
            patchKnowledgeUploadSnapshot((prev) => ({
              ...prev,
              uploading: false,
              uploadQueue: reconcileInterruptedUploadQueue(prev.uploadQueue || [], null).map((q) =>
                q.status === 'uploading' && (!q.taskId || !activeKbPollTaskIds.has(q.taskId))
                  ? {
                      ...q,
                      status: 'error',
                      error: UPLOAD_INTERRUPTED_BY_REFRESH_MSG,
                      progressMessage: UPLOAD_INTERRUPTED_BY_REFRESH_MSG,
                    }
                  : q,
              ),
            }));
          }
        }
      } catch {
        // 即使任务探测异常，也清理本进程已丢失 File 句柄的本地 pending 队列项，避免界面永久悬挂等待态
        if (activeLocalUploadItemIds.size === 0) {
          const snap = useTaskStore
            .getState()
            .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);
          if (snap?.uploadQueue?.some((q) => q.status === 'pending')) {
            patchKnowledgeUploadSnapshot((prev) => ({
              ...prev,
              uploadQueue: reconcileInterruptedUploadQueue(prev.uploadQueue || [], null),
            }));
          }
        }
      }
    };

    void recoverKbUploadTask();
  }, [loadKnowledgeBases, loadEmbeddingConfig, loadCompanyMeta, loadCompanyProfiles]);

  // 响应 URL 参数 &suggest_kb=...：命中已有知识库则自动定位，否则打开新建表单并预填名称
  useEffect(() => {
    if (activeTab !== 'kb' || !kbListLoaded) return;
    const suggest = parsedQuery.suggestKb;
    if (!suggest) {
      lastAppliedSuggestKbRef.current = '';
      return;
    }
    if (lastAppliedSuggestKbRef.current === suggest) return;
    lastAppliedSuggestKbRef.current = suggest;

    const matched = knowledgeBases.find(
      (kb) => kb.name.trim().toLowerCase() === suggest.toLowerCase(),
    );
    if (matched) {
      setSelectedKbId(matched.id);
      setShowCreateForm(false);
      setSuggestKbNotice(
        canUploadKb
          ? `AI 助手已定位到推荐知识库「${matched.name}」，可直接拖拽文档入库。`
          : `AI 助手已定位到知识库「${matched.name}」，可直接浏览与检索资料。`,
      );
    } else if (canCreateKb) {
      setKbSidebarCollapsed(false);
      setShowCreateForm(true);
      setNewKbName(suggest);
      setCreateError(null);
      setSuggestKbNotice(`AI 助手建议新建知识库「${suggest}」，已预填名称，确认创建后即可上传文档。`);
    } else {
      setSuggestKbNotice(`暂未找到名为「${suggest}」的知识库，如需新增请联系管理员。`);
    }
  }, [activeTab, kbListLoaded, parsedQuery.suggestKb, knowledgeBases, canCreateKb, canUploadKb]);

  const handleTabChange = (nextTab: KnowledgeTab) => {
    setSearchParams({ tab: nextTab });
  };

  const totalCompanyAssets = useMemo(
    () => companyProfiles.reduce((sum, p) => sum + (p.asset_count || 0), 0),
    [companyProfiles],
  );
  const totalExpiredAssets = useMemo(
    () => companyProfiles.reduce((sum, p) => sum + (p.expired_asset_count || 0), 0),
    [companyProfiles],
  );

  // 切换知识库时清空旧的检索与非进行中的上传队列，避免跨库混淆
  const handleSelectKb = (kbId: string) => {
    if (isMobile) setKbSidebarCollapsed(true);
    if (kbId === selectedKbId) return;
    setSelectedKbId(kbId);
    setDeleteConfirmId('');
    setSearchResults(null);
    setSearchError(null);
    setSearchNeedsReindex(false);
    if (!uploading) {
      updateUploadSnapshot({ kbId, uploadQueue: [] });
    }
  };

  const handleCreateKb = async () => {
    if (!canCreateKb) return;
    const trimmed = newKbName.trim();
    if (!trimmed) {
      setCreateError('请输入知识库名称');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await knowledgeApi.create({
        name: trimmed,
        embedding_model: embeddingConfig?.model || undefined,
      });
      setNewKbName('');
      setShowCreateForm(false);
      setSuggestKbNotice(null);
      setSearchResults(null);
      setSearchError(null);
      setSearchNeedsReindex(false);
      if (!uploading) {
        updateUploadSnapshot({ kbId: res.data.id, uploadQueue: [] });
      }
      await loadKnowledgeBases(res.data.id);
      if (isMobile) setKbSidebarCollapsed(true);
    } catch (err: unknown) {
      setCreateError(getApiErrorMessage(err, '创建知识库失败'));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteKb = async (kbId: string) => {
    if (!canDeleteKb || reindexState?.kbId === kbId) return;
    setDeletingId(kbId);
    setListError(null);
    try {
      await knowledgeApi.delete(kbId);
      setDeleteConfirmId('');
      if (selectedKbId === kbId) {
        setSearchResults(null);
        setSearchError(null);
        setSearchNeedsReindex(false);
      }
      if (uploadTargetKbId === kbId && !uploading) {
        updateUploadSnapshot({ kbId: '', uploadQueue: [] });
      }
      await loadKnowledgeBases();
    } catch (err: unknown) {
      setListError(getApiErrorMessage(err, '删除知识库失败'));
    } finally {
      setDeletingId('');
    }
  };

  const handleCancelUploadTask = useCallback(async (taskId?: string) => {
    if (!taskId) return;
    try {
      const res = await tasksApi.cancel(taskId);
      if (res.data?.cancelled === false) {
        patchKnowledgeUploadSnapshot((prev) => ({
          ...prev,
          uploadQueue: (prev.uploadQueue || []).map((q) =>
            q.taskId === taskId ? { ...q, cancelAllowed: false } : q,
          ),
        }));
        return;
      }
      patchKnowledgeUploadSnapshot((prev) => ({
        ...prev,
        uploadQueue: (prev.uploadQueue || []).map((q) =>
          q.taskId === taskId ? { ...q, progressMessage: '正在取消入库...' } : q,
        ),
      }));
    } catch {
      // 忽略取消接口异常
    }
  }, []);

  const processUploadFiles = async (files: FileList | File[]) => {
    if (!canUploadKb || !selectedKb || uploadBlocked) return;
    const currentSnap = useTaskStore
      .getState()
      .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);
    if (currentSnap?.uploading) return;

    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    const batchId = Date.now();
    const initialItems: UploadQueueItem[] = fileArray.map((file, idx) => {
      const ext = getFileExt(file.name);
      const validExt = ALLOWED_EXTENSIONS.includes(ext);
      const nonEmpty = file.size > 0;
      const valid = validExt && nonEmpty;
      return {
        id: `${batchId}-${idx}-${file.name}`,
        fileName: file.name,
        fileSize: file.size,
        status: valid ? 'pending' : 'error',
        error: !validExt
          ? `不支持的文件格式 (${ext || '无扩展名'})，仅支持 ${ALLOWED_EXTENSIONS.join(' / ')}`
          : !nonEmpty
            ? '文件为空（0 字节），请确认原文件存在且内容完整后重新选择'
            : undefined,
      };
    });

    for (const item of initialItems) {
      if (item.status === 'pending') {
        activeLocalUploadItemIds.add(item.id);
      }
    }

    const targetKbId = selectedKb.id;
    updateUploadSnapshot((prev) => ({
      ...prev,
      kbId: targetKbId,
      uploading: true,
      uploadQueue: [
        ...initialItems,
        ...(prev.kbId === targetKbId && Array.isArray(prev.uploadQueue) ? prev.uploadQueue : []),
      ],
    }));

    let latestTotalDocs: number | null = null;
    let batchCancelled = false;

    try {
      for (let i = 0; i < fileArray.length; i += 1) {
        const item = initialItems[i];
        if (item.status === 'error') continue;
        if (batchCancelled) {
          activeLocalUploadItemIds.delete(item.id);
          updateUploadSnapshot((prev) => ({
            ...prev,
            uploadQueue: (prev.uploadQueue || []).map((q) =>
              q.id === item.id ? { ...q, status: 'error', error: '已取消入库' } : q,
            ),
          }));
          continue;
        }

        updateUploadSnapshot((prev) => ({
          ...prev,
          uploadQueue: (prev.uploadQueue || []).map((q) =>
            q.id === item.id
              ? {
                  ...q,
                  status: 'uploading',
                  progress: 0.06,
                  progressMessage: '正在提交文档到后台处理...',
                  elapsedSeconds: 0,
                  cancelAllowed: true,
                }
              : q,
          ),
        }));

        try {
          const res = await knowledgeApi.upload(targetKbId, fileArray[i], { asyncMode: true });
          const taskId = res.data?.task_id;
          if (taskId) {
            useTaskStore.getState().notifyTaskStarted({
              task_id: taskId,
              task_type: 'kb_upload',
              status: 'running',
              progress: 0.08,
              progress_message: '正在解析文档...',
              project_id: null,
              meta: { kb_id: targetKbId, filename: item.fileName },
            });
            updateUploadSnapshot((prev) => ({
              ...prev,
              uploadQueue: (prev.uploadQueue || []).map((q) =>
                q.id === item.id
                  ? {
                      ...q,
                      status: 'uploading',
                      taskId,
                      progress: 0.08,
                      progressMessage: '正在解析文档...',
                      elapsedSeconds: 0,
                      cancelAllowed: true,
                    }
                  : q,
              ),
            }));
            const outcome = await pollKbUploadTaskInBackground(taskId, item.id, targetKbId);
            if (outcome.status === 'cancelled') {
              batchCancelled = true;
            }
            if (typeof outcome.totalDocs === 'number') {
              latestTotalDocs = outcome.totalDocs;
              if (mountedRef.current) {
                setKnowledgeBases((prev) =>
                  prev.map((kb) =>
                    kb.id === targetKbId ? { ...kb, doc_count: outcome.totalDocs as number } : kb,
                  ),
                );
              }
            }
          } else {
            latestTotalDocs = res.data.total_docs;
            updateUploadSnapshot((prev) => ({
              ...prev,
              uploadQueue: (prev.uploadQueue || []).map((q) =>
                q.id === item.id
                  ? {
                      ...q,
                      status: 'success',
                      progress: 1,
                      progressMessage: '入库完成',
                      chunksAdded: res.data.chunks_added,
                      warnings: res.data.warnings,
                    }
                  : q,
              ),
              latestDocCountByKb: {
                ...(prev.latestDocCountByKb || {}),
                [targetKbId]: res.data.total_docs,
              },
            }));
            if (mountedRef.current) {
              setKnowledgeBases((prev) =>
                prev.map((kb) =>
                  kb.id === targetKbId ? { ...kb, doc_count: res.data.total_docs } : kb,
                ),
              );
            }
          }
        } catch (err: unknown) {
          const status = (err as { response?: { status?: number } })?.response?.status;
          const rawMsg = getApiErrorMessage(err, '文档解析或向量入库失败');
          const errMsg =
            status === 404 && rawMsg.includes('知识库不存在')
              ? '当前所选知识库已不存在或已被删除，已自动刷新列表，请重新选择知识库后上传'
              : rawMsg;
          if (status === 404 && rawMsg.includes('知识库不存在') && mountedRef.current) {
            void loadKnowledgeBases();
          }
          updateUploadSnapshot((prev) => ({
            ...prev,
            uploadQueue: (prev.uploadQueue || []).map((q) =>
              q.id === item.id ? { ...q, status: 'error', error: errMsg } : q,
            ),
          }));
        } finally {
          activeLocalUploadItemIds.delete(item.id);
        }
      }
    } finally {
      for (const item of initialItems) {
        activeLocalUploadItemIds.delete(item.id);
      }
      updateUploadSnapshot({ uploading: false });
      if (latestTotalDocs !== null && mountedRef.current) {
        void loadKnowledgeBases(targetKbId);
        void loadKbDocuments(targetKbId);
      }
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (uploadBlocked) {
      e.target.value = '';
      return;
    }
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (picked.length > 0) {
      void processUploadFiles(picked);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (!selectedKb || uploadBlocked) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void processUploadFiles(e.dataTransfer.files);
    }
  };

  const handleSearch = async (overrideQuery?: string) => {
    if (!selectedKb) return;
    const q = (overrideQuery ?? searchQuery).trim();
    if (!q) {
      setSearchError('请输入检索测试语句');
      return;
    }
    const safeTopK = Math.max(1, Math.min(20, Number.isFinite(topK) ? Math.floor(topK) : 5));
    setSearching(true);
    setSearchError(null);
    setSearchNeedsReindex(false);
    try {
      const res = await knowledgeApi.search(selectedKb.id, q, safeTopK);
      setSearchResults(res.data.results || []);
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      const errMsg = getApiErrorMessage(err, '知识库检索失败');
      setSearchResults(null);
      setSearchError(errMsg);
      const needsReindex = status === 409 || isIndexReindexError(errMsg);
      setSearchNeedsReindex(needsReindex);
      if (needsReindex) {
        void loadKnowledgeBases(selectedKb.id);
        void loadEmbeddingConfig();
      }
    } finally {
      setSearching(false);
    }
  };

  // 企业档案加载失败的提示：企业档案与资质证照两个页签共用
  const companyProfilesErrorAlert = companyProfilesError ? (
    <Alert variant="danger">
      <AlertTriangle />
      <AlertDescription>{companyProfilesError}</AlertDescription>
      <AlertAction>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          onClick={() => void loadCompanyProfiles()}
          disabled={companyProfilesLoading}
        >
          <RefreshCw className={cn(companyProfilesLoading && 'animate-spin')} />
          <span>重试加载</span>
        </Button>
      </AlertAction>
    </Alert>
  ) : null;

  const showLeftSidebar = !kbSidebarCollapsed || !selectedKb;

  return (
    <PageContainer>
      <PageHeader
        title="知识库"
        description="拿不准资料该放哪里，可以问 AI 助手"
        actions={<PageHelpGuide moduleKey="knowledge" />}
      />

      {/* 顶部三功能分区页签（与 URL ?tab=kb|profile|assets 双向同步） */}
      <Tabs
        value={activeTab}
        onValueChange={(value) => handleTabChange(value as KnowledgeTab)}
        className="gap-3.5 md:gap-5"
      >
        <TabsList variant="underline" aria-label="知识库功能切换">
          <TabsTrigger value="kb">
            <BookOpen className="size-3.5" />
            <span>参考文档库</span>
            <TabsCount>{knowledgeBases.length}</TabsCount>
          </TabsTrigger>
          <TabsTrigger value="profile">
            <Building2 className="size-3.5" />
            <span>企业基础档案</span>
            <TabsCount>{companyProfiles.length}</TabsCount>
          </TabsTrigger>
          <TabsTrigger value="assets">
            <FileImage className="size-3.5" />
            <span>资质证照库</span>
            <TabsCount>{totalCompanyAssets}</TabsCount>
            {totalExpiredAssets > 0 && (
              <Tooltip content={`${totalExpiredAssets} 份证照已过期`} wrapperClassName="shrink-0">
                <span className="size-1.75 rounded-full bg-destructive" />
              </Tooltip>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="profile" className="flex flex-col gap-3.5 md:gap-5">
          {companyProfilesErrorAlert}
          <CompanyProfilePanel
            profiles={companyProfiles}
            selectedProfileId={selectedCompanyProfileId}
            loadingProfiles={companyProfilesLoading}
            placeholders={companyPlaceholders}
            focusSection={parsedQuery.section}
            onSelectProfile={setSelectedCompanyProfileId}
            onProfilesChanged={loadCompanyProfiles}
            onSwitchToAssets={() => handleTabChange('assets')}
          />
        </TabsContent>

        <TabsContent value="assets" className="flex flex-col gap-3.5 md:gap-5">
          {companyProfilesErrorAlert}
          <CompanyAssetsPanel
            profiles={companyProfiles}
            selectedProfileId={selectedCompanyProfileId}
            slots={companySlots}
            initialSlotKey={parsedQuery.slot}
            onSelectProfile={setSelectedCompanyProfileId}
            onProfilesChanged={loadCompanyProfiles}
            onSwitchToProfile={() => handleTabChange('profile')}
          />
        </TabsContent>

        <TabsContent value="kb" className="flex flex-col gap-3.5 md:gap-5">
          {isKbReadOnly && <div className="text-xs text-muted-foreground">只读，如需修改请联系管理员</div>}

          {suggestKbNotice && (
            <Alert variant="info">
              <Compass />
              <AlertDescription>{suggestKbNotice}</AlertDescription>
              <AlertClose onClick={() => setSuggestKbNotice(null)} />
            </Alert>
          )}

          {/* 未配置检索模型密钥醒目警告条 */}
          {needsEmbeddingKey && (
            <Alert variant="warning">
              <AlertTriangle />
              <AlertDescription>
                <strong>未配置资料检索模型密钥：</strong>
                {embeddingConfig?.model ? `当前模型 ${embeddingConfig.model}，` : ''}
                {canManageLlm
                  ? '请前往「平台设置 → 模型配置」填写密钥后再上传文档。'
                  : '请联系管理员在平台设置中完成检索模型密钥配置。'}
              </AlertDescription>
              {canManageLlm && (
                <AlertAction>
                  <Button variant="secondary" size="sm" type="button" onClick={() => navigate('/settings?tab=llm')}>
                    <span>去配置</span>
                    <ArrowRight />
                  </Button>
                </AlertAction>
              )}
            </Alert>
          )}

          {/* 主工作区：左侧可收起知识库列表 + 右侧上传与检索；手机端单列，先列表后详情 */}
          <div
            className={cn(
              'grid grid-cols-1 items-start gap-3.5 md:gap-5',
              showLeftSidebar && 'md:grid-cols-[308px_minmax(0,1fr)]',
            )}
          >
            {/* 左侧栏：知识库列表 */}
            {showLeftSidebar && (
              <Card asChild size="sm" className="min-w-0">
                <section>
                  <CardContent className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h3 className="text-base leading-snug font-semibold text-foreground">知识库列表</h3>
                      <div className="flex items-center gap-1.5">
                        <Tooltip content="刷新列表">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            onClick={() => {
                              void loadKnowledgeBases();
                              void loadEmbeddingConfig();
                            }}
                            disabled={listLoading}
                            aria-label="刷新知识库列表"
                          >
                            <RefreshCw className={cn(listLoading && 'animate-spin')} />
                          </Button>
                        </Tooltip>
                        {canCreateKb && (
                          <Button
                            variant="soft"
                            size="sm"
                            type="button"
                            onClick={() => {
                              setShowCreateForm((prev) => !prev);
                              setCreateError(null);
                            }}
                          >
                            <Plus />
                            <span>新建</span>
                          </Button>
                        )}
                        {selectedKb && (
                          <Tooltip content="收起知识库列表">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() => setKbSidebarCollapsed(true)}
                              aria-label="收起知识库列表"
                              className="md:w-7.5 md:px-0"
                            >
                              <PanelLeftClose />
                              <span className="md:hidden">收起</span>
                            </Button>
                          </Tooltip>
                        )}
                      </div>
                    </div>

                    {knowledgeBases.length >= 5 && (
                      <InputGroup size="sm">
                        <InputGroupAddon>
                          <Search />
                        </InputGroupAddon>
                        <InputGroupInput
                          type="text"
                          value={kbFilter}
                          onChange={(e) => setKbFilter(e.target.value)}
                          placeholder="筛选知识库名称..."
                        />
                      </InputGroup>
                    )}

                    {/* 新建知识库内联表单 */}
                    {canCreateKb && showCreateForm && (
                      <div className="flex flex-col gap-2 rounded-md border bg-muted/50 p-3">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-semibold text-foreground">新建知识库</span>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            onClick={() => {
                              setShowCreateForm(false);
                              setCreateError(null);
                            }}
                            className="size-6"
                            aria-label="取消新建知识库"
                          >
                            <X />
                          </Button>
                        </div>
                        <Input
                          size="sm"
                          type="text"
                          value={newKbName}
                          onChange={(e) => {
                            setNewKbName(e.target.value);
                            if (createError) setCreateError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter') void handleCreateKb();
                          }}
                          placeholder="如：公司资质与业绩库"
                          autoFocus
                        />
                        <div className="flex flex-wrap gap-1.5">
                          {QUICK_KB_SUGGESTIONS.map((name) => (
                            <Button
                              key={name}
                              variant="chip"
                              size="sm"
                              type="button"
                              onClick={() => setNewKbName(name)}
                              className="h-6.5"
                            >
                              + {name}
                            </Button>
                          ))}
                        </div>
                        {createError && <div className="text-xs text-destructive">{createError}</div>}
                        <div className="mt-0.5 flex justify-end gap-1.5">
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => {
                              setShowCreateForm(false);
                              setCreateError(null);
                            }}
                          >
                            取消
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            type="button"
                            onClick={() => void handleCreateKb()}
                            disabled={creating || !newKbName.trim()}
                          >
                            {creating && <Spinner className="size-3" aria-hidden="true" />}
                            <span>{creating ? '创建中...' : '确认创建'}</span>
                          </Button>
                        </div>
                      </div>
                    )}

                    {listError && (
                      <Alert variant="danger" size="sm">
                        <AlertDescription>{listError}</AlertDescription>
                      </Alert>
                    )}

                    {/* 列表主体 */}
                    {listLoading && knowledgeBases.length === 0 ? (
                      <Empty className="gap-2 px-3 py-8">
                        <Spinner className="size-5 text-muted-foreground" aria-hidden="true" />
                        <span className="text-sm text-muted-foreground">正在加载知识库...</span>
                      </Empty>
                    ) : knowledgeBases.length === 0 ? (
                      <Empty className="gap-3.5 px-3 py-8">
                        <EmptyHeader>
                          <EmptyMedia>
                            <FolderOpen className="size-8 text-muted-foreground/50" />
                          </EmptyMedia>
                          <EmptyTitle className="text-body">暂无知识库</EmptyTitle>
                          <EmptyDescription className="text-xs">
                            {canCreateKb
                              ? '创建第一个知识库并上传企业资质或历史标书'
                              : '管理员尚未建立知识库，建立后可在此检索参考资料'}
                          </EmptyDescription>
                        </EmptyHeader>
                        {canCreateKb && (
                          <EmptyContent>
                            <Button variant="primary" size="sm" type="button" onClick={() => setShowCreateForm(true)}>
                              <Plus />
                              <span>新建知识库</span>
                            </Button>
                          </EmptyContent>
                        )}
                      </Empty>
                    ) : filteredKnowledgeBases.length === 0 ? (
                      <Empty className="px-3 py-6">
                        <EmptyDescription>未找到匹配「{kbFilter}」的知识库</EmptyDescription>
                      </Empty>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {filteredKnowledgeBases.map((kb) => {
                          const isSelected = kb.id === selectedKbId;
                          const confirmingDelete = deleteConfirmId === kb.id;
                          const isDeleting = deletingId === kb.id;

                          return (
                            <Item
                              key={kb.id}
                              variant="outline"
                              data-active={isSelected || undefined}
                              className="flex-col flex-nowrap items-stretch gap-2 rounded-md p-3 md:gap-2 md:p-3 data-[active=true]:border-l-3 data-[active=true]:border-l-primary data-[active=true]:ring-0"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <ItemButton
                                  aria-pressed={isSelected}
                                  onClick={() => handleSelectKb(kb.id)}
                                  className={cn(
                                    'text-sm leading-snug font-semibold break-words',
                                    isSelected ? 'text-primary-strong' : 'text-foreground',
                                  )}
                                >
                                  {kb.name}
                                </ItemButton>
                                {canDeleteKb && !confirmingDelete && (
                                  <Tooltip content="删除知识库" wrapperClassName="shrink-0">
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      type="button"
                                      disabled={reindexState?.kbId === kb.id}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setDeleteConfirmId(kb.id);
                                      }}
                                      aria-label={`删除知识库「${kb.name}」`}
                                      className="size-6"
                                    >
                                      <Trash2 />
                                    </Button>
                                  </Tooltip>
                                )}
                              </div>

                              <div className="flex items-center justify-between gap-2">
                                <Badge variant={isSelected ? 'primary' : 'neutral'}>{kb.doc_count} 段资料</Badge>
                                <span className="text-xs text-muted-foreground">{formatDateTime(kb.created_at)}</span>
                              </div>

                              {canDeleteKb && confirmingDelete && (
                                // relative：叠在整行的选择区域上面，点这一条不会选中该知识库
                                <div
                                  className="relative mt-0.5 flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-t-destructive-border pt-2"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <span className="text-xs font-medium text-destructive">
                                    确认删除此知识库及全部已传资料？
                                  </span>
                                  <div className="ml-auto flex shrink-0 gap-1.5">
                                    <Button
                                      variant="danger"
                                      size="sm"
                                      type="button"
                                      onClick={() => void handleDeleteKb(kb.id)}
                                      disabled={isDeleting || reindexState?.kbId === kb.id}
                                      className="h-6.5 px-2 py-0"
                                    >
                                      {isDeleting ? '删除中' : '确认删除'}
                                    </Button>
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      type="button"
                                      onClick={() => setDeleteConfirmId('')}
                                      disabled={isDeleting}
                                      className="h-6.5 px-2 py-0"
                                    >
                                      取消
                                    </Button>
                                  </div>
                                </div>
                              )}
                            </Item>
                          );
                        })}
                      </div>
                    )}
                  </CardContent>
                </section>
              </Card>
            )}

            {/* 右侧主区 */}
            {selectedKb ? (
              <div className="flex min-w-0 flex-col gap-4">
                {/* 当前知识库概览头 */}
                <Card asChild size="sm">
                  <section>
                    <CardContent className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-[1_1_100%] md:flex-[1_1_260px]">
                        <div className="flex flex-wrap items-center gap-2">
                          {!showLeftSidebar && (
                            <>
                              <Tooltip content="展开左侧知识库列表">
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => setKbSidebarCollapsed(false)}
                                >
                                  <PanelLeftOpen />
                                  <span className="md:hidden">切换知识库 ({knowledgeBases.length})</span>
                                  <span className="max-md:hidden">展开列表 ({knowledgeBases.length})</span>
                                </Button>
                              </Tooltip>
                              <Select value={selectedKb.id} onValueChange={handleSelectKb}>
                                <SelectTrigger
                                  size="sm"
                                  aria-label="切换知识库"
                                  className="max-w-full font-semibold md:w-auto md:max-w-60"
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {knowledgeBases.map((kb) => (
                                    <SelectItem key={kb.id} value={kb.id}>
                                      {kb.name}（{kb.doc_count} 段）
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </>
                          )}
                          {showLeftSidebar && (
                            <h3 className="text-lg font-bold break-words text-foreground">{selectedKb.name}</h3>
                          )}
                        </div>
                        {selectedKb.embedding_model && (
                          <div className="mt-1 text-xs text-muted-foreground">索引模型：{selectedKb.embedding_model}</div>
                        )}
                      </div>
                      <div className="flex max-w-full flex-wrap items-center gap-2">
                        {canUploadKb && (
                          <Tooltip content="更换检索模型后，用当前模型重新计算已收录资料的向量，无需重新上传文档">
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              disabled={reindexStartBlocked}
                              onClick={() => {
                                setReindexNotice(null);
                                setReindexConfirmKbId(selectedKb.id);
                              }}
                            >
                              <RefreshCw />
                              <span>重建索引</span>
                            </Button>
                          </Tooltip>
                        )}
                        <Tooltip
                          content={generateStepAccess.unlocked ? '前往第 2 步：投标生成' : generateStepAccess.disabledReason}
                        >
                          <Button
                            variant="soft"
                            size="sm"
                            type="button"
                            disabled={!generateStepAccess.unlocked}
                            onClick={() => {
                              if (generateStepAccess.unlocked) navigate('/generate');
                            }}
                          >
                            <span>前往投标生成使用</span>
                            {generateStepAccess.unlocked ? <ArrowRight /> : <Lock />}
                          </Button>
                        </Tooltip>
                      </div>
                    </CardContent>
                  </section>
                </Card>

                {/* 索引重建：进度 / 二次确认 / 结果 / 索引模型与当前检索模型不一致的提醒，同一时间只显示一项 */}
                {reindexingSelectedKb && reindexState ? (
                  <Alert variant="info">
                    <Spinner aria-hidden="true" />
                    <AlertDescription>
                      <div className="flex justify-between gap-2 font-semibold">
                        <span className="min-w-0 break-words">{reindexState.message}</span>
                        <span className="shrink-0 tabular-nums">{reindexPct}%</span>
                      </div>
                      <Progress aria-label="索引重建进度" value={reindexPct} size="sm" className="mt-2" />
                      <div className="mt-1.5 text-xs">
                        重建期间该知识库暂停上传与删除；切换到新索引之前，原索引不受影响。
                      </div>
                    </AlertDescription>
                    {reindexState.taskId && (
                      <AlertAction>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={handleCancelReindex}
                          disabled={!reindexState.cancelAllowed}
                        >
                          取消重建
                        </Button>
                      </AlertAction>
                    )}
                  </Alert>
                ) : reindexConfirmKbId === selectedKb.id ? (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertDescription>
                      <strong>确认重建索引？</strong>
                      {selectedKb.doc_count > 0
                        ? `将用当前检索模型${currentEmbeddingModel ? `「${currentEmbeddingModel}」` : ''}重新计算 ${selectedKb.doc_count} 段资料的向量，无需重新上传文档。此操作会消耗模型额度，耗时取决于资料量。`
                        : '该知识库没有资料，将重新创建空索引，不消耗模型额度。'}
                    </AlertDescription>
                    <AlertAction className="flex-nowrap gap-1.5">
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        onClick={() => void handleStartReindex(selectedKb.id)}
                        disabled={reindexStartBlocked}
                      >
                        确认重建
                      </Button>
                      <Button variant="secondary" size="sm" type="button" onClick={() => setReindexConfirmKbId('')}>
                        取消
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : reindexNotice && reindexNotice.kbId === selectedKb.id ? (
                  <Alert
                    role="status"
                    variant={reindexNotice.kind === 'success' ? 'success' : 'danger'}
                  >
                    {reindexNotice.kind === 'success' ? <CheckCircle2 /> : <XCircle />}
                    <AlertDescription>{reindexNotice.text}</AlertDescription>
                    <AlertClose onClick={() => setReindexNotice(null)} tooltip="关闭提示" />
                  </Alert>
                ) : selectedKbIndexStale ? (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertDescription>
                      <strong>索引模型与当前检索模型不一致：</strong>
                      该知识库的索引由「{selectedKb.embedding_model}」建立，当前检索模型为「{currentEmbeddingModel}」，
                      当前已暂停上传与检索。
                      {canUploadKb ? '请先重建索引后再使用，无需重新上传已有文档。' : '请联系管理员重建索引。'}
                    </AlertDescription>
                    {canUploadKb && (
                      <AlertAction>
                        <Button
                          variant="primary"
                          size="sm"
                          type="button"
                          disabled={reindexStartBlocked}
                          onClick={() => {
                            setReindexNotice(null);
                            setReindexConfirmKbId(selectedKb.id);
                          }}
                        >
                          <RefreshCw />
                          <span>立即重建索引</span>
                        </Button>
                      </AlertAction>
                    )}
                  </Alert>
                ) : null}

                {/* a) 文档上传入库卡片（仅具备上传权限的管理员可见） */}
                {canUploadKb && (
                  <Card asChild>
                    <section>
                      <CardContent className="flex flex-col gap-3.5">
                        <SectionHeader
                          icon={<Upload />}
                          title="上传公司资料文档"
                          actions={
                            uploadQueue.length > 0 && !uploading ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => updateUploadSnapshot({ uploadQueue: [] })}
                              >
                                清空记录
                              </Button>
                            ) : undefined
                          }
                        />

                        <div className="flex flex-col gap-2.5">
                          <div className="flex justify-end">
                            <Button
                              variant="soft"
                              size="sm"
                              type="button"
                              onClick={() => setSearchParams({ tab: 'assets' })}
                            >
                              <FileImage />
                              <span>证照/审计扫描件去「资质证照库」上传</span>
                              <ArrowRight />
                            </Button>
                          </div>

                          <input
                            className="hidden"
                            ref={fileInputRef}
                            type="file"
                            multiple
                            accept={ALLOWED_EXTENSIONS.join(',')}
                            onChange={handleFileInputChange}
                          />

                          <Tooltip
                            display="block"
                            content={
                              reindexingSelectedKb ? '索引重建期间暂停上传' : selectedKbIndexStale ? '请先重建索引' : ''
                            }
                          >
                            <div
                              className={cn(
                                'rounded-md border-[1.5px] border-dashed px-5 py-6 text-center transition-colors',
                                isDragging ? 'border-primary bg-primary-soft' : 'border-input bg-muted/50',
                                uploadBlocked ? 'cursor-not-allowed opacity-75' : 'cursor-pointer',
                              )}
                              role="button"
                              tabIndex={uploadBlocked ? -1 : 0}
                              aria-disabled={uploadBlocked}
                              aria-label="选择要上传的文档"
                              onClick={() => {
                                if (!uploadBlocked) fileInputRef.current?.click();
                              }}
                              onKeyDown={(e) => {
                                if (uploadBlocked) return;
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  fileInputRef.current?.click();
                                }
                              }}
                              onDragOver={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                if (!uploadBlocked) setIsDragging(true);
                              }}
                              onDragLeave={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setIsDragging(false);
                              }}
                              onDrop={handleDrop}
                            >
                              {uploading ? (
                                (() => {
                                  const activeItem = uploadQueue.find((q) => q.status === 'uploading');
                                  const pct = Math.max(
                                    5,
                                    Math.min(99, Math.round((activeItem?.progress ?? 0.08) * 100)),
                                  );
                                  return (
                                    <div className="mx-auto max-w-115">
                                      <Spinner className="mx-auto mb-2 size-6 text-primary" aria-hidden="true" />
                                      <div className="text-base font-semibold text-primary-strong">
                                        {activeItem?.progressMessage || '正在解析文档并入库...'}
                                      </div>
                                      <Progress aria-label="文档入库进度" value={pct} size="sm" className="mt-2.5" />
                                      <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                                        <span className="truncate">{activeItem?.fileName || '后台文档入库'}</span>
                                        <span className="shrink-0 tabular-nums">
                                          {pct}%
                                          {typeof activeItem?.elapsedSeconds === 'number' && activeItem.elapsedSeconds > 0
                                            ? ` · 已耗时 ${activeItem.elapsedSeconds}s`
                                            : ''}
                                        </span>
                                      </div>
                                      {uploadTargetKbId && uploadTargetKbId !== selectedKbId && (
                                        <div className="mt-1.5 text-xs text-muted-foreground">
                                          当前入库目标：{knowledgeBases.find((kb) => kb.id === uploadTargetKbId)?.name || uploadTargetKbId}（完成前暂停新上传）
                                        </div>
                                      )}
                                    </div>
                                  );
                                })()
                              ) : (
                                <>
                                  <Upload
                                    className={cn(
                                      'mx-auto mb-2 size-6',
                                      isDragging ? 'text-primary' : 'text-muted-foreground',
                                    )}
                                  />
                                  <div className="text-base font-semibold text-foreground">
                                    点击此处或将文字版文档拖拽至框内上传
                                  </div>
                                  <div className="mt-1 text-xs text-muted-foreground">
                                    支持可复制文字的 PDF / Word (.docx, .doc) / TXT / Markdown / HTML 批量导入（同名文件重传自动覆盖更新）
                                  </div>
                                  <div className="mt-0.5 text-xs text-warning-strong">
                                    内容会参与 AI 检索，请勿上传涉密文件或身份证、执照等隐私原件
                                  </div>
                                </>
                              )}
                            </div>
                          </Tooltip>
                        </div>

                        {/* 本次上传任务与切片结果表格 */}
                        {uploadQueue.length > 0 && (
                          <Table>
                            <TableHeader>
                              <TableRow>
                                <TableHead className="min-w-40 md:min-w-60">文档名称</TableHead>
                                <TableHead className="w-27.5">状态</TableHead>
                                <TableHead className="min-w-50">入库处理结果</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {uploadQueue.map((item) => {
                                const itemPct = Math.max(5, Math.min(99, Math.round((item.progress ?? 0.08) * 100)));
                                return (
                                  <TableRow key={item.id}>
                                    <TableCell>
                                      <div className="flex min-w-0 items-center gap-2">
                                        {item.status === 'uploading' && (
                                          <Spinner className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                                        )}
                                        {item.status === 'success' && (
                                          <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                                        )}
                                        {item.status === 'error' && <XCircle className="size-3.5 shrink-0 text-destructive" />}
                                        {item.status === 'pending' && (
                                          <FileText className="size-3.5 shrink-0 text-muted-foreground/70" />
                                        )}
                                        <div className="min-w-0">
                                          <div className="font-medium wrap-anywhere text-foreground">{item.fileName}</div>
                                          <div className="text-xs text-muted-foreground">{formatFileSize(item.fileSize)}</div>
                                        </div>
                                      </div>
                                    </TableCell>
                                    <TableCell>
                                      {item.status === 'pending' && <Badge variant="neutral">等待中</Badge>}
                                      {item.status === 'uploading' && <Badge variant="primary">处理中</Badge>}
                                      {item.status === 'success' && <Badge variant="success">入库成功</Badge>}
                                      {item.status === 'error' && <Badge variant="danger">入库失败</Badge>}
                                    </TableCell>
                                    <TableCell>
                                      {item.status === 'pending' && (
                                        <span className="text-xs text-muted-foreground">等待读取与整理入库...</span>
                                      )}
                                      {item.status === 'uploading' && (
                                        <div className="flex flex-col gap-1.5">
                                          <div className="flex items-center justify-between gap-2 text-xs">
                                            <span className="font-medium text-primary">
                                              {item.progressMessage || '正在读取文字、拆分段落并建立检索目录...'}
                                            </span>
                                            <div className="flex shrink-0 items-center gap-2">
                                              <span className="text-muted-foreground tabular-nums">
                                                {itemPct}%
                                                {typeof item.elapsedSeconds === 'number' && item.elapsedSeconds > 0
                                                  ? ` · ${item.elapsedSeconds}s`
                                                  : ''}
                                              </span>
                                              {item.taskId && (
                                                <Button
                                                  variant="soft"
                                                  size="sm"
                                                  type="button"
                                                  disabled={item.cancelAllowed === false}
                                                  onClick={() => void handleCancelUploadTask(item.taskId)}
                                                  className="h-5.5 px-2 py-0 text-2xs"
                                                >
                                                  {item.cancelAllowed === false ? '落库中' : '取消'}
                                                </Button>
                                              )}
                                            </div>
                                          </div>
                                          <Progress aria-label={`${item.fileName} 入库进度`} value={itemPct} size="xs" />
                                        </div>
                                      )}
                                      {item.status === 'success' && (
                                        <div className="text-xs text-body">
                                          已收录 <strong>{item.chunksAdded ?? 0}</strong> 段资料内容
                                          {item.warnings && item.warnings.length > 0 && (
                                            <div className="mt-0.5 text-warning-strong">提示：{item.warnings.join('；')}</div>
                                          )}
                                        </div>
                                      )}
                                      {item.status === 'error' && (
                                        <div className="flex flex-wrap items-center gap-2 text-xs break-words text-destructive">
                                          <span>{item.error}</span>
                                          {canUploadKb && isIndexReindexError(item.error) && (
                                            <Button
                                              variant="soft"
                                              size="sm"
                                              type="button"
                                              disabled={reindexStartBlocked}
                                              onClick={() => {
                                                setReindexNotice(null);
                                                setReindexConfirmKbId(selectedKb.id);
                                              }}
                                              className="h-6 px-2 py-0"
                                            >
                                              <RefreshCw />
                                              <span>重建索引</span>
                                            </Button>
                                          )}
                                          {canManageLlm && isEmbeddingConfigError(item.error) && (
                                            <Button
                                              variant="soft"
                                              size="sm"
                                              type="button"
                                              onClick={() => navigate('/settings?tab=llm')}
                                              className="h-6 px-2 py-0"
                                            >
                                              立即配置
                                            </Button>
                                          )}
                                          {isScannedOrCertError(item.error) &&
                                            (() => {
                                              const suggested = suggestAssetSlotForFileName(item.fileName);
                                              return (
                                                <Button
                                                  variant="soft"
                                                  size="sm"
                                                  type="button"
                                                  onClick={() =>
                                                    setSearchParams(
                                                      suggested
                                                        ? { tab: 'assets', slot: suggested.slot }
                                                        : { tab: 'assets' },
                                                    )
                                                  }
                                                  className="h-6 px-2 py-0"
                                                >
                                                  <FileImage />
                                                  <span>
                                                    {suggested
                                                      ? `去「资质证照库 · ${suggested.label}」本地上传`
                                                      : '去「资质证照库」本地上传'}
                                                  </span>
                                                </Button>
                                              );
                                            })()}
                                        </div>
                                      )}
                                    </TableCell>
                                  </TableRow>
                                );
                              })}
                            </TableBody>
                          </Table>
                        )}
                      </CardContent>
                    </section>
                  </Card>
                )}

                {/* 已收录文档清单（支持查看库内文件与单篇删除） */}
                <Card asChild>
                  <section>
                    <CardContent className="flex flex-col gap-3">
                      <SectionHeader
                        icon={<FileText />}
                        title="已收录文档清单"
                        titleExtra={kbDocuments.length > 0 ? <TabsCount>{kbDocuments.length}</TabsCount> : undefined}
                        actions={
                          <Tooltip content="刷新文档清单">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() => void loadKbDocuments(selectedKb.id)}
                              disabled={kbDocsLoading}
                            >
                              <RefreshCw className={cn(kbDocsLoading && 'animate-spin')} />
                              <span>刷新</span>
                            </Button>
                          </Tooltip>
                        }
                      />

                      {kbDocsError && (
                        <Alert variant="danger">
                          <AlertDescription>{kbDocsError}</AlertDescription>
                          <AlertAction>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => void loadKbDocuments(selectedKb.id)}
                            >
                              重试
                            </Button>
                          </AlertAction>
                        </Alert>
                      )}

                      {kbDocsLoading && kbDocuments.length === 0 ? (
                        <Empty className="gap-1.5 px-3 py-6">
                          <Spinner className="size-5 text-muted-foreground" aria-hidden="true" />
                          <span className="text-xs text-muted-foreground">正在读取已收录文档清单...</span>
                        </Empty>
                      ) : kbDocuments.length === 0 ? (
                        <Empty className="rounded-md border border-dashed border-input bg-muted/50 px-3.5 py-6">
                          <EmptyDescription className="text-xs">
                            {selectedKb.doc_count > 0
                              ? '历史导入的资料未记录文件名，无法按文件列出'
                              : canUploadKb
                                ? '暂无已收录文档，请在上方上传企业资质、历史标书或产品手册'
                                : '当前知识库暂未上传资料，请联系管理员补充文档'}
                          </EmptyDescription>
                        </Empty>
                      ) : (
                        <Table containerClassName="max-h-70 overflow-y-auto">
                          <TableHeader>
                            <TableRow>
                              {/* 手机端后两列按内容收窄，把宽度留给文件名，避免整表横向滚动 */}
                              <TableHead className="min-w-28">文档文件名</TableHead>
                              <TableHead className="text-right md:w-27.5">收录段落</TableHead>
                              {canDeleteKb && <TableHead className="text-right md:w-37.5">操作</TableHead>}
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {kbDocuments.map((doc) => {
                              const confirming = deleteDocConfirmName === doc.doc_name;
                              const isDeletingThis = deletingDocName === doc.doc_name;
                              return (
                                <TableRow key={doc.doc_name}>
                                  <TableCell>
                                    <div className="flex min-w-0 items-center gap-2">
                                      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                                      <span className="font-medium break-all text-foreground">{doc.doc_name}</span>
                                    </div>
                                  </TableCell>
                                  <TableCell className="text-right whitespace-nowrap tabular-nums">
                                    <Badge variant="neutral">{doc.chunks_count} 段</Badge>
                                  </TableCell>
                                  {canDeleteKb && (
                                    <TableCell className="text-right whitespace-nowrap">
                                      {confirming ? (
                                        <div className="inline-flex items-center gap-1.5">
                                          <Button
                                            variant="danger"
                                            size="sm"
                                            type="button"
                                            disabled={Boolean(deletingDocName) || reindexingSelectedKb}
                                            onClick={() => void handleDeleteKbDocument(selectedKb.id, doc.doc_name)}
                                            className="h-6 px-2 py-0"
                                          >
                                            {isDeletingThis ? '删除中' : '确认删除'}
                                          </Button>
                                          <Button
                                            variant="secondary"
                                            size="sm"
                                            type="button"
                                            disabled={Boolean(deletingDocName)}
                                            onClick={() => setDeleteDocConfirmName('')}
                                            className="h-6 px-2 py-0"
                                          >
                                            取消
                                          </Button>
                                        </div>
                                      ) : (
                                        <Tooltip content="从知识库中删除此文档">
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            type="button"
                                            disabled={Boolean(deletingDocName) || reindexingSelectedKb}
                                            onClick={() => setDeleteDocConfirmName(doc.doc_name)}
                                            className="h-6 px-2 py-0 text-destructive hover:not-disabled:text-destructive"
                                          >
                                            <Trash2 />
                                            <span>删除</span>
                                          </Button>
                                        </Tooltip>
                                      )}
                                    </TableCell>
                                  )}
                                </TableRow>
                              );
                            })}
                          </TableBody>
                        </Table>
                      )}
                    </CardContent>
                  </section>
                </Card>

                {/* b) 资料检索卡片（只读成员默认展开，管理员按需展开验证） */}
                <Card asChild size={showSearchTest ? 'default' : 'sm'}>
                  <section>
                    <CardContent className="flex flex-col gap-3.5">
                      <SectionHeader
                        icon={<Search />}
                        title={canUploadKb ? '检索测试' : '知识库内容检索'}
                        actions={
                          canUploadKb ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => setShowSearchTest((prev) => !prev)}
                              aria-expanded={showSearchTest}
                            >
                              {showSearchTest ? <ChevronUp /> : <ChevronDown />}
                              <span>{showSearchTest ? '收起' : '展开测试'}</span>
                            </Button>
                          ) : undefined
                        }
                      />

                      {showSearchTest && (
                        <>
                          <div className="flex flex-col gap-2.5">
                            <div className="flex flex-wrap items-center gap-2.5 md:gap-2">
                              <InputGroup className="flex-[1_1_100%] md:min-w-55 md:flex-1">
                                <InputGroupAddon>
                                  <Search />
                                </InputGroupAddon>
                                <InputGroupInput
                                  type="text"
                                  value={searchQuery}
                                  onChange={(e) => {
                                    setSearchQuery(e.target.value);
                                    if (searchError) {
                                      setSearchError(null);
                                      setSearchNeedsReindex(false);
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.nativeEvent.isComposing) return;
                                    if (e.key === 'Enter') void handleSearch();
                                  }}
                                  placeholder="输入关键词，如：信息安全资质、售后服务响应时间"
                                />
                              </InputGroup>
                              {/* 带底色的紧凑组合框（“最多显示 [N] 条”一个整体）：桌面外框 36px、数字框 24px；
                                  手机端外框 40px、数字框 32px（16px 字），整块都可点按聚焦数字框 */}
                              <label className="inline-flex h-9 items-center gap-1.5 rounded-md border border-input bg-muted/50 px-2.5 text-xs whitespace-nowrap text-muted-foreground max-md:h-10">
                                <span>最多显示</span>
                                <Input
                                  type="number"
                                  min={1}
                                  max={20}
                                  value={topK}
                                  onChange={(e) => setTopK(Math.max(1, Math.min(20, Number(e.target.value) || 5)))}
                                  className="h-6 w-11.5 rounded-sm px-1.5 py-0 text-center max-md:h-8 max-md:w-12"
                                />
                                <span>条</span>
                              </label>
                              <Button
                                variant="primary"
                                type="button"
                                onClick={() => void handleSearch()}
                                disabled={searching || !searchQuery.trim()}
                              >
                                {searching ? <Spinner className="size-3.5" aria-hidden="true" /> : <Search />}
                                <span>{searching ? '搜索中...' : canUploadKb ? '搜索测试' : '检索资料'}</span>
                              </Button>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs text-muted-foreground">示例查询：</span>
                              {QUICK_SEARCH_EXAMPLES.map((example) => (
                                <Button
                                  key={example}
                                  variant="chip"
                                  size="sm"
                                  type="button"
                                  onClick={() => {
                                    setSearchQuery(example);
                                    void handleSearch(example);
                                  }}
                                  className="h-6.5"
                                >
                                  {example}
                                </Button>
                              ))}
                            </div>
                          </div>

                          {searchError && (
                            <Alert
                              variant={searchNeedsReindex || isIndexReindexError(searchError) ? 'warning' : 'danger'}
                            >
                              {(searchNeedsReindex || isIndexReindexError(searchError)) && <AlertTriangle />}
                              <AlertDescription>
                                {(searchNeedsReindex || isIndexReindexError(searchError)) && (
                                  <strong>索引需重建：</strong>
                                )}
                                {searchError}
                              </AlertDescription>
                              {canUploadKb && (searchNeedsReindex || isIndexReindexError(searchError)) ? (
                                <AlertAction>
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    type="button"
                                    disabled={reindexStartBlocked}
                                    onClick={() => {
                                      setReindexNotice(null);
                                      setReindexConfirmKbId(selectedKb.id);
                                    }}
                                  >
                                    <RefreshCw />
                                    <span>立即重建索引</span>
                                  </Button>
                                </AlertAction>
                              ) : canManageLlm && isEmbeddingConfigError(searchError) ? (
                                <AlertAction>
                                  <Button
                                    variant="danger"
                                    size="sm"
                                    type="button"
                                    onClick={() => navigate('/settings?tab=llm')}
                                  >
                                    去配置
                                  </Button>
                                </AlertAction>
                              ) : null}
                            </Alert>
                          )}

                          {searchResults !== null && (
                            <div className="flex flex-col gap-2.5">
                              <div className="flex items-center gap-2 text-sm font-semibold text-body">
                                <span>匹配到的资料段落</span>
                                <Badge variant="neutral">共找到 {searchResults.length} 段</Badge>
                              </div>

                              {searchResults.length === 0 ? (
                                <Empty className="rounded-md border border-dashed border-input bg-muted/50 px-4 py-6">
                                  <EmptyDescription>
                                    {selectedKb.doc_count === 0
                                      ? canUploadKb
                                        ? '当前知识库还没有上传过资料，请先在上方上传文件后再试'
                                        : '当前知识库暂未录入资料，请联系管理员上传文档'
                                      : canUploadKb
                                        ? '没找到匹配度较高的段落，可换个关键词试试，或补充上传相关资料'
                                        : '没找到匹配度较高的段落，可换个关键词试试'}
                                  </EmptyDescription>
                                </Empty>
                              ) : (
                                <div className="flex flex-col gap-2.5">
                                  {searchResults.map((item, idx) => {
                                    const source = item.metadata?.source || '未知来源文件';
                                    const scoreValue = typeof item.score === 'number' ? item.score : 0;
                                    return (
                                      <div className="rounded-md border bg-card px-3.5 py-3" key={`${idx}-${source}`}>
                                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                          <div className="flex min-w-0 items-center gap-2">
                                            <Badge variant="primary">#{idx + 1}</Badge>
                                            <span className="inline-flex items-center gap-1.5 text-sm font-semibold break-all text-foreground">
                                              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                                              {source}
                                            </span>
                                          </div>
                                          <Badge variant="success" className="tabular-nums">
                                            匹配度 {scoreValue > 1 ? Math.round(scoreValue) : Math.round(Math.max(0, scoreValue) * 100)}%
                                          </Badge>
                                        </div>
                                        <div className="max-h-55 overflow-auto rounded-sm border bg-muted/50 px-3 py-2.5 text-sm leading-relaxed break-words whitespace-pre-wrap text-body">
                                          {item.text}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </CardContent>
                  </section>
                </Card>
              </div>
            ) : (
              <Card asChild className="gap-0 py-0 md:py-0">
                <section>
                  <Empty className="px-4 py-10 md:px-6 md:py-16">
                    <EmptyHeader className="max-w-130 gap-1.5">
                      <EmptyMedia className="mb-1.5">
                        <BookOpen className="size-10 text-muted-foreground/50" />
                      </EmptyMedia>
                      <EmptyTitle>
                        {knowledgeBases.length > 0
                          ? '请选择一个知识库'
                          : canCreateKb
                            ? '新建一个知识库，上传文字版资料'
                            : '知识库暂未建立'}
                      </EmptyTitle>
                      {!canCreateKb && knowledgeBases.length === 0 && (
                        <EmptyDescription>管理员上传资料后，可在此检索并在编标时自动引用</EmptyDescription>
                      )}
                    </EmptyHeader>
                    {canCreateKb && (
                      <EmptyContent>
                        <Button
                          variant="primary"
                          type="button"
                          onClick={() => {
                            setKbSidebarCollapsed(false);
                            setShowCreateForm(true);
                          }}
                        >
                          <Plus />
                          <span>新建知识库</span>
                        </Button>
                        <Button variant="secondary" type="button" onClick={() => setSearchParams({ tab: 'assets' })}>
                          <FileImage />
                          <span>去资质证照库上传扫描件</span>
                        </Button>
                      </EmptyContent>
                    )}
                  </Empty>
                </section>
              </Card>
            )}
          </div>
        </TabsContent>
      </Tabs>
    </PageContainer>
  );
}
