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
  Loader2,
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

const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.doc', '.txt', '.md', '.html'];

const QUICK_KB_SUGGESTIONS = ['公司资质与业绩库', '历史优秀标书库', '产品参数与技术手册'];
const QUICK_SEARCH_EXAMPLES = ['信息安全资质', '售后服务响应时间', '类似项目业绩'];
const KNOWLEDGE_UPLOAD_SNAPSHOT_KEY = 'knowledge:upload';

const activeKbPollTaskIds = new Set<string>();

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
}

interface KnowledgeUploadSnapshot {
  kbId?: string;
  uploading?: boolean;
  uploadQueue?: UploadQueueItem[];
  latestDocCountByKb?: Record<string, number>;
}

function patchKnowledgeUploadSnapshot(
  updater:
    | Partial<KnowledgeUploadSnapshot>
    | ((prev: KnowledgeUploadSnapshot) => KnowledgeUploadSnapshot),
) {
  useTaskStore.getState().setPageSnapshot(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY, (prev) => {
    const typedPrev = prev as KnowledgeUploadSnapshot;
    return typeof updater === 'function' ? updater(typedPrev) : { ...typedPrev, ...updater };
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

function isEmbeddingConfigError(msg?: string | null): boolean {
  if (!msg) return false;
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

  const initialUploadSnap = useTaskStore
    .getState()
    .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);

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
      useTaskStore.getState().setPageSnapshot(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY, (prev) => {
        const typedPrev = prev as KnowledgeUploadSnapshot;
        return typeof updater === 'function' ? updater(typedPrev) : { ...typedPrev, ...updater };
      });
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
            const existing = (prev.uploadQueue || []).find((q) => q.taskId === activeTask.task_id);
            const nextQueue = existing
              ? (prev.uploadQueue || []).map((q) =>
                  q.taskId === activeTask.task_id
                    ? {
                        ...q,
                        status: 'uploading' as const,
                        progress: Math.max(0.05, Math.min(0.99, activeTask.progress || 0.1)),
                        progressMessage: activeTask.progress_message || '正在解析并建立索引...',
                        elapsedSeconds: Math.max(0, Math.round(activeTask.elapsed_seconds || 0)),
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
                  },
                  ...(prev.uploadQueue || []),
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
              patchKnowledgeUploadSnapshot({ uploading: false });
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
                uploadQueue: (prev.uploadQueue || []).map((q) =>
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
          }
        }

        // 若后端无活跃任务且本地无轮询循环，清理遗留 uploading 态
        if (activeKbPollTaskIds.size === 0) {
          const snap = useTaskStore
            .getState()
            .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);
          if (snap?.uploading) {
            patchKnowledgeUploadSnapshot({ uploading: false });
          }
        }
      } catch {
        // 忽略任务探测异常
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
      await tasksApi.cancel(taskId);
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
        }
      }
    } finally {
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
    try {
      const res = await knowledgeApi.search(selectedKb.id, q, safeTopK);
      setSearchResults(res.data.results || []);
    } catch (err: unknown) {
      setSearchResults(null);
      setSearchError(getApiErrorMessage(err, '知识库检索失败'));
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="bm-page">
      {/* 顶部标题区 */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <h2 className="bm-page-title">知识库</h2>
          <p className="bm-page-subtitle">拿不准资料该放哪里，可以问 AI 助手</p>
        </div>

        <div className="bm-page-header-actions">
          <PageHelpGuide moduleKey="knowledge" />
        </div>
      </div>

      {/* 顶部三功能分区页签（与 URL ?tab=kb|profile|assets 双向同步） */}
      <div
        className="bm-tabs-underline bm-scroll-tabs"
        role="tablist"
        aria-label="知识库功能切换"
        style={{ maxWidth: '100%', overflowX: 'auto', flexWrap: 'nowrap', WebkitOverflowScrolling: 'touch' }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'kb'}
          onClick={() => handleTabChange('kb')}
          className={`bm-tab-underline${activeTab === 'kb' ? ' is-active' : ''}`}
        >
          <BookOpen size={14} />
          <span>参考文档库</span>
          <span className="bm-tab-count">{knowledgeBases.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'profile'}
          onClick={() => handleTabChange('profile')}
          className={`bm-tab-underline${activeTab === 'profile' ? ' is-active' : ''}`}
        >
          <Building2 size={14} />
          <span>企业基础档案</span>
          <span className="bm-tab-count">{companyProfiles.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'assets'}
          onClick={() => handleTabChange('assets')}
          className={`bm-tab-underline${activeTab === 'assets' ? ' is-active' : ''}`}
        >
          <FileImage size={14} />
          <span>资质证照库</span>
          <span className="bm-tab-count">{totalCompanyAssets}</span>
          {totalExpiredAssets > 0 && (
            <span
              title={`${totalExpiredAssets} 份证照已过期`}
              style={{
                width: '7px',
                height: '7px',
                borderRadius: '50%',
                background: 'var(--color-danger)',
                flexShrink: 0,
              }}
            />
          )}
        </button>
      </div>

      {(activeTab === 'profile' || activeTab === 'assets') && companyProfilesError && (
        <div
          className="bm-callout bm-callout-danger"
          style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
            <AlertTriangle size={15} style={{ flexShrink: 0 }} />
            <span>{companyProfilesError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadCompanyProfiles()}
            disabled={companyProfilesLoading}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <RefreshCw size={12} style={companyProfilesLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
            <span>重试加载</span>
          </button>
        </div>
      )}

      {activeTab === 'profile' && (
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
      )}

      {activeTab === 'assets' && (
        <CompanyAssetsPanel
          profiles={companyProfiles}
          selectedProfileId={selectedCompanyProfileId}
          slots={companySlots}
          initialSlotKey={parsedQuery.slot}
          onSelectProfile={setSelectedCompanyProfileId}
          onProfilesChanged={loadCompanyProfiles}
          onSwitchToProfile={() => handleTabChange('profile')}
        />
      )}

      {activeTab === 'kb' && (
        <>
          {/* 渐进式披露：本页操作步骤指引 */}

          {isKbReadOnly && <div className="bm-section-meta">只读，如需修改请联系管理员</div>}

          {suggestKbNotice && (
            <div
              className="bm-callout bm-callout-info"
              style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Compass size={15} style={{ flexShrink: 0 }} />
                <span>{suggestKbNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setSuggestKbNotice(null)}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                style={{ width: '24px', height: '24px' }}
                aria-label="关闭提示"
              >
                <X size={13} />
              </button>
            </div>
          )}

      {/* 未配置检索模型密钥醒目警告条 */}
      {needsEmbeddingKey && (
        <div
          className="bm-callout bm-callout-warning"
          style={{
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1, minWidth: isMobile ? 0 : '240px' }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              <strong>未配置资料检索模型密钥：</strong>
              {embeddingConfig?.model ? `当前模型 ${embeddingConfig.model}，` : ''}
              {canManageLlm
                ? '请前往「平台设置 → 模型配置」填写密钥后再上传文档。'
                : '请联系管理员在平台设置中完成检索模型密钥配置。'}
            </div>
          </div>
          {canManageLlm && (
            <button
              type="button"
              onClick={() => navigate('/settings?tab=llm')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ flexShrink: 0 }}
            >
              <span>去配置</span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      )}

      {/* 主工作区：左侧可收起知识库列表 + 右侧上传与检索 */}
      {(() => {
        const showLeftSidebar = !kbSidebarCollapsed || !selectedKb;
        return (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: !isMobile && showLeftSidebar ? '308px minmax(0, 1fr)' : 'minmax(0, 1fr)',
              gap: isMobile ? '14px' : '18px',
              alignItems: 'start',
            }}
          >
            {/* 左侧栏：知识库列表 */}
            {showLeftSidebar && (
              <section className="bm-card bm-card-pad-sm" style={{ minWidth: 0 }}>
                <div className="bm-card-header" style={{ marginBottom: '12px' }}>
                  <h3 className="bm-section-title" style={{ fontSize: '14px' }}>
                    <span>知识库列表</span>
                  </h3>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <button
                      type="button"
                      onClick={() => {
                        void loadKnowledgeBases();
                        void loadEmbeddingConfig();
                      }}
                      disabled={listLoading}
                      title="刷新列表"
                      aria-label="刷新知识库列表"
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                    >
                      <RefreshCw size={13} style={listLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                    </button>
                    {canCreateKb && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowCreateForm((prev) => !prev);
                          setCreateError(null);
                        }}
                        className="bm-btn bm-btn-soft bm-btn-sm"
                      >
                        <Plus size={13} />
                        <span>新建</span>
                      </button>
                    )}
                    {selectedKb && (
                      <button
                        type="button"
                        onClick={() => setKbSidebarCollapsed(true)}
                        title="收起知识库列表"
                        aria-label="收起知识库列表"
                        className={isMobile ? 'bm-btn bm-btn-ghost bm-btn-sm' : 'bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon'}
                      >
                        <PanelLeftClose size={14} />
                        {isMobile && <span>收起</span>}
                      </button>
                    )}
                  </div>
                </div>

                {knowledgeBases.length >= 5 && (
                  <div className="bm-search-box" style={{ width: '100%', marginBottom: '10px' }}>
                    <span className="bm-search-icon">
                      <Search size={13} />
                    </span>
                    <input
                      type="text"
                      value={kbFilter}
                      onChange={(e) => setKbFilter(e.target.value)}
                      placeholder="筛选知识库名称..."
                      className="bm-input bm-input-sm"
                    />
                  </div>
                )}

          {/* 新建知识库内联表单 */}
          {canCreateKb && showCreateForm && (
            <div
              style={{
                marginBottom: '12px',
                padding: '12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>新建知识库</span>
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateForm(false);
                    setCreateError(null);
                  }}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '24px', height: '24px' }}
                  aria-label="取消新建知识库"
                >
                  <X size={13} />
                </button>
              </div>
              <input
                type="text"
                value={newKbName}
                onChange={(e) => {
                  setNewKbName(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCreateKb();
                }}
                placeholder="如：公司资质与业绩库"
                autoFocus
                className="bm-input bm-input-sm"
              />
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                {QUICK_KB_SUGGESTIONS.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setNewKbName(name)}
                    className="bm-quick-chip"
                    style={{ fontSize: '12px', padding: '3px 8px', gap: '4px' }}
                  >
                    + {name}
                  </button>
                ))}
              </div>
              {createError && (
                <div style={{ fontSize: '12px', color: 'var(--color-danger)', marginTop: '6px' }}>{createError}</div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateForm(false);
                    setCreateError(null);
                  }}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateKb()}
                  disabled={creating || !newKbName.trim()}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  {creating && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                  <span>{creating ? '创建中...' : '确认创建'}</span>
                </button>
              </div>
            </div>
          )}

          {listError && (
            <div className="bm-callout bm-callout-danger" style={{ marginBottom: '12px', padding: '9px 12px', fontSize: '12px' }}>
              <span>{listError}</span>
            </div>
          )}

          {/* 列表主体 */}
          {listLoading && knowledgeBases.length === 0 ? (
            <div className="bm-empty" style={{ padding: '32px 12px' }}>
              <Loader2 size={20} style={{ marginBottom: '8px', animation: 'spin 1s linear infinite' }} />
              <span style={{ fontSize: '13px' }}>正在加载知识库...</span>
            </div>
          ) : knowledgeBases.length === 0 ? (
            <div className="bm-empty" style={{ padding: '28px 12px' }}>
              <FolderOpen size={32} color="var(--color-border-strong)" style={{ marginBottom: '10px' }} />
              <div style={{ fontWeight: 600, color: 'var(--color-text-body)', marginBottom: '4px', fontSize: '14px' }}>
                暂无知识库
              </div>
              <div style={{ fontSize: '12px', marginBottom: canCreateKb ? '14px' : 0 }}>
                {canCreateKb
                  ? '创建第一个知识库并上传企业资质或历史标书'
                  : '管理员尚未建立知识库，建立后可在此检索参考资料'}
              </div>
              {canCreateKb && (
                <button
                  type="button"
                  onClick={() => setShowCreateForm(true)}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  <Plus size={14} />
                  <span>新建知识库</span>
                </button>
              )}
            </div>
          ) : filteredKnowledgeBases.length === 0 ? (
            <div className="bm-empty" style={{ padding: '24px 12px', fontSize: '13px' }}>
              未找到匹配「{kbFilter}」的知识库
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {filteredKnowledgeBases.map((kb) => {
                const isSelected = kb.id === selectedKbId;
                const confirmingDelete = deleteConfirmId === kb.id;
                const isDeleting = deletingId === kb.id;

                return (
                  <div
                    key={kb.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectKb(kb.id)}
                    onKeyDown={(e) => {
                      // 内部删除按钮自身处理键盘事件，只响应列表项本身
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectKb(kb.id);
                      }
                    }}
                    style={{
                      padding: '11px 12px',
                      borderRadius: 'var(--radius-md)',
                      cursor: 'pointer',
                      border: `1px solid ${isSelected ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                      borderLeft: isSelected
                        ? '3px solid var(--color-primary)'
                        : '1px solid var(--color-border)',
                      background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                      transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: '8px',
                      }}
                    >
                      <div
                        style={{
                          fontSize: '13px',
                          fontWeight: 600,
                          color: isSelected ? 'var(--color-primary-hover)' : 'var(--color-text)',
                          wordBreak: 'break-word',
                          lineHeight: 1.4,
                        }}
                      >
                        {kb.name}
                      </div>
                      {canDeleteKb && !confirmingDelete && (
                        <button
                          type="button"
                          disabled={reindexState?.kbId === kb.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteConfirmId(kb.id);
                          }}
                          title="删除知识库"
                          aria-label={`删除知识库「${kb.name}」`}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          style={{ width: '24px', height: '24px', flexShrink: 0 }}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginTop: '8px',
                        gap: '8px',
                      }}
                    >
                      <span className={`bm-badge ${isSelected ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                        {kb.doc_count} 段资料
                      </span>
                      <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                        {formatDateTime(kb.created_at)}
                      </span>
                    </div>

                    {canDeleteKb && confirmingDelete && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                          marginTop: '10px',
                          paddingTop: '8px',
                          borderTop: '1px dashed var(--color-danger-border)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '8px',
                        }}
                      >
                        <span style={{ fontSize: '12px', color: 'var(--color-danger)', fontWeight: 500 }}>
                          确认删除此知识库及全部已传资料？
                        </span>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => void handleDeleteKb(kb.id)}
                            disabled={isDeleting || reindexState?.kbId === kb.id}
                            className="bm-btn bm-btn-danger bm-btn-sm"
                            style={{ height: '26px', padding: '0 8px' }}
                          >
                            {isDeleting ? '删除中' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteConfirmId('')}
                            disabled={isDeleting}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: '26px', padding: '0 8px' }}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
            )}

        {/* 右侧主区 */}
        {selectedKb ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 }}>
            {/* 当前知识库概览头 */}
            <section
              className="bm-card bm-card-pad-sm"
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '12px',
              }}
            >
              <div style={{ minWidth: 0, flex: isMobile ? '1 1 100%' : '1 1 260px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {!showLeftSidebar && (
                    <>
                      <button
                        type="button"
                        onClick={() => setKbSidebarCollapsed(false)}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                        title="展开左侧知识库列表"
                      >
                        <PanelLeftOpen size={13} />
                        <span>{isMobile ? `切换知识库 (${knowledgeBases.length})` : `展开列表 (${knowledgeBases.length})`}</span>
                      </button>
                      <select
                        aria-label="切换知识库"
                        value={selectedKb.id}
                        onChange={(e) => handleSelectKb(e.target.value)}
                        className="bm-select bm-select-sm"
                        style={{
                          width: isMobile ? '100%' : 'auto',
                          maxWidth: isMobile ? '100%' : '240px',
                          minWidth: 0,
                          fontWeight: 600,
                        }}
                      >
                        {knowledgeBases.map((kb) => (
                          <option key={kb.id} value={kb.id}>
                            {kb.name}（{kb.doc_count} 段）
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                  {showLeftSidebar && (
                    <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)', margin: 0, wordBreak: 'break-word' }}>
                      {selectedKb.name}
                    </h3>
                  )}
                </div>
                {selectedKb.embedding_model && (
                  <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                    索引模型：{selectedKb.embedding_model}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', maxWidth: '100%' }}>
                {canUploadKb && (
                  <button
                    type="button"
                    disabled={reindexStartBlocked}
                    onClick={() => {
                      setReindexNotice(null);
                      setReindexConfirmKbId(selectedKb.id);
                    }}
                    title="更换检索模型后，用当前模型重新计算已收录资料的向量，无需重新上传文档"
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <RefreshCw size={13} />
                    <span>重建索引</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={!generateStepAccess.unlocked}
                  onClick={() => {
                    if (generateStepAccess.unlocked) navigate('/generate');
                  }}
                  title={generateStepAccess.unlocked ? '前往第 2 步：投标生成' : generateStepAccess.disabledReason}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                  style={{ cursor: generateStepAccess.unlocked ? 'pointer' : 'not-allowed' }}
                >
                  <span>前往投标生成使用</span>
                  {generateStepAccess.unlocked ? <ArrowRight size={13} /> : <Lock size={12} />}
                </button>
              </div>
            </section>

            {/* 索引重建：进度 / 二次确认 / 结果 / 索引模型与当前检索模型不一致的提醒，同一时间只显示一项 */}
            {reindexingSelectedKb && reindexState ? (
              <div className="bm-callout bm-callout-info" style={{ alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                <Loader2 size={16} style={{ flexShrink: 0, animation: 'spin 1s linear infinite' }} />
                <div style={{ flex: '1 1 260px', minWidth: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', fontWeight: 600 }}>
                    <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{reindexState.message}</span>
                    <span style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                      {reindexPct}%
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="索引重建进度"
                    aria-valuenow={reindexPct}
                    style={{
                      marginTop: '8px',
                      height: '6px',
                      borderRadius: '999px',
                      background: 'var(--color-border)',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${reindexPct}%`,
                        height: '100%',
                        background: 'var(--color-primary)',
                        transition: 'width 260ms ease',
                      }}
                    />
                  </div>
                  <div style={{ marginTop: '6px', fontSize: '12px' }}>
                    重建期间该知识库暂停上传与删除；切换到新索引之前，原索引不受影响。
                  </div>
                </div>
                {reindexState.taskId && (
                  <button
                    type="button"
                    onClick={handleCancelReindex}
                    disabled={!reindexState.cancelAllowed}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                    style={{ flexShrink: 0 }}
                  >
                    取消重建
                  </button>
                )}
              </div>
            ) : reindexConfirmKbId === selectedKb.id ? (
              <div
                className="bm-callout bm-callout-warning"
                style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 320px', minWidth: 0 }}>
                  <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <strong>确认重建索引？</strong>
                    {selectedKb.doc_count > 0
                      ? `将用当前检索模型${currentEmbeddingModel ? `「${currentEmbeddingModel}」` : ''}重新计算 ${selectedKb.doc_count} 段资料的向量，无需重新上传文档。此操作会消耗模型额度，耗时取决于资料量。`
                      : '该知识库没有资料，将重新创建空索引，不消耗模型额度。'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                  <button
                    type="button"
                    onClick={() => void handleStartReindex(selectedKb.id)}
                    disabled={reindexStartBlocked}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    确认重建
                  </button>
                  <button
                    type="button"
                    onClick={() => setReindexConfirmKbId('')}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : reindexNotice && reindexNotice.kbId === selectedKb.id ? (
              <div
                role="status"
                className={`bm-callout ${reindexNotice.kind === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
                style={{ alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', minWidth: 0 }}>
                  {reindexNotice.kind === 'success' ? (
                    <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                  ) : (
                    <XCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                  )}
                  <span style={{ wordBreak: 'break-word' }}>{reindexNotice.text}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setReindexNotice(null)}
                  title="关闭提示"
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ flexShrink: 0 }}
                >
                  <X size={13} />
                </button>
              </div>
            ) : selectedKbIndexStale ? (
              <div
                className="bm-callout bm-callout-warning"
                style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 320px', minWidth: 0 }}>
                  <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    <strong>索引模型与当前检索模型不一致：</strong>
                    该知识库的索引由「{selectedKb.embedding_model}」建立，当前检索模型为「{currentEmbeddingModel}」，
                    继续使用会检索报错或结果不准。
                    {canUploadKb ? '请先重建索引再上传，无需重新上传已有文档。' : '请联系管理员重建索引。'}
                  </div>
                </div>
              </div>
            ) : null}

            {/* a) 文档上传入库卡片（仅具备上传权限的管理员可见） */}
            {canUploadKb && (
            <section className="bm-card bm-card-pad">
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <Upload size={15} color="var(--color-primary)" />
                  <span>上传公司资料文档</span>
                </h3>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {uploadQueue.length > 0 && !uploading && (
                    <button
                      type="button"
                      onClick={() => updateUploadSnapshot({ uploadQueue: [] })}
                      className="bm-btn bm-btn-ghost bm-btn-sm"
                    >
                      清空记录
                    </button>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: '10px' }}>
                <button
                  type="button"
                  onClick={() => setSearchParams({ tab: 'assets' })}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  <FileImage size={12} />
                  <span>证照/审计扫描件去「资质证照库」上传</span>
                  <ArrowRight size={12} />
                </button>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ALLOWED_EXTENSIONS.join(',')}
                onChange={handleFileInputChange}
                style={{ display: 'none' }}
              />

              <div
                role="button"
                tabIndex={uploadBlocked ? -1 : 0}
                aria-disabled={uploadBlocked}
                aria-label="选择要上传的文档"
                title={reindexingSelectedKb ? '索引重建期间暂停上传' : selectedKbIndexStale ? '请先重建索引' : undefined}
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
                style={{
                  border: `1.5px dashed ${isDragging ? 'var(--color-primary)' : 'var(--color-border-strong)'}`,
                  borderRadius: 'var(--radius-md)',
                  padding: '24px 20px',
                  textAlign: 'center',
                  background: isDragging ? 'var(--color-primary-light)' : 'var(--color-surface-subtle)',
                  cursor: uploadBlocked ? 'not-allowed' : 'pointer',
                  transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                  opacity: uploadBlocked ? 0.75 : 1,
                }}
              >
                {uploading ? (
                  (() => {
                    const activeItem = uploadQueue.find((q) => q.status === 'uploading');
                    const pct = Math.max(
                      5,
                      Math.min(99, Math.round((activeItem?.progress ?? 0.08) * 100)),
                    );
                    return (
                      <div style={{ maxWidth: '460px', margin: '0 auto' }}>
                        <Loader2
                          size={24}
                          color="var(--color-primary)"
                          style={{ margin: '0 auto 8px', animation: 'spin 1s linear infinite' }}
                        />
                        <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-primary-hover)' }}>
                          {activeItem?.progressMessage || '正在解析文档并入库...'}
                        </div>
                        <div
                          style={{
                            marginTop: '10px',
                            width: '100%',
                            height: '6px',
                            borderRadius: '999px',
                            background: 'var(--color-border)',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: `${pct}%`,
                              height: '100%',
                              background: 'var(--color-primary)',
                              transition: 'width 260ms ease',
                            }}
                          />
                        </div>
                        <div
                          style={{
                            marginTop: '6px',
                            fontSize: '12px',
                            color: 'var(--color-text-secondary)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '8px',
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {activeItem?.fileName || '后台文档入库'}
                          </span>
                          <span style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                            {pct}%
                            {typeof activeItem?.elapsedSeconds === 'number' && activeItem.elapsedSeconds > 0
                              ? ` · 已耗时 ${activeItem.elapsedSeconds}s`
                              : ''}
                          </span>
                        </div>
                        {uploadTargetKbId && uploadTargetKbId !== selectedKbId && (
                          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '6px' }}>
                            当前入库目标：{knowledgeBases.find((kb) => kb.id === uploadTargetKbId)?.name || uploadTargetKbId}（完成前暂停新上传）
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <>
                    <Upload
                      size={24}
                      color={isDragging ? 'var(--color-primary)' : 'var(--color-text-secondary)'}
                      style={{ margin: '0 auto 8px' }}
                    />
                    <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      点击此处或将文字版文档拖拽至框内上传
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                      支持可复制文字的 PDF / Word (.docx, .doc) / TXT / Markdown / HTML 批量导入（同名文件重传自动覆盖更新）
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-warning-hover)', marginTop: '2px' }}>
                      内容会参与 AI 检索，请勿上传涉密文件或身份证、执照等隐私原件
                    </div>
                  </>
                )}
              </div>

              {/* 本次上传任务与切片结果表格 */}
              {uploadQueue.length > 0 && (
                <div
                  className="bm-table-wrap"
                  style={{ marginTop: '14px', overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}
                >
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th>文档名称</th>
                        <th style={{ width: '110px' }}>状态</th>
                        <th>入库处理结果</th>
                      </tr>
                    </thead>
                    <tbody>
                      {uploadQueue.map((item) => (
                        <tr key={item.id}>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                              {item.status === 'uploading' && (
                                <Loader2
                                  size={14}
                                  color="var(--color-primary)"
                                  style={{ flexShrink: 0, animation: 'spin 1s linear infinite' }}
                                />
                              )}
                              {item.status === 'success' && (
                                <CheckCircle2 size={14} color="var(--color-success)" style={{ flexShrink: 0 }} />
                              )}
                              {item.status === 'error' && (
                                <XCircle size={14} color="var(--color-danger)" style={{ flexShrink: 0 }} />
                              )}
                              {item.status === 'pending' && (
                                <FileText size={14} color="var(--color-text-muted)" style={{ flexShrink: 0 }} />
                              )}
                              <div style={{ minWidth: 0 }}>
                                <div
                                  style={{
                                    fontWeight: 500,
                                    color: 'var(--color-text)',
                                    wordBreak: 'break-all',
                                  }}
                                >
                                  {item.fileName}
                                </div>
                                <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                                  {formatFileSize(item.fileSize)}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td>
                            {item.status === 'pending' && <span className="bm-badge bm-badge-neutral">等待中</span>}
                            {item.status === 'uploading' && <span className="bm-badge bm-badge-primary">处理中</span>}
                            {item.status === 'success' && <span className="bm-badge bm-badge-success">入库成功</span>}
                            {item.status === 'error' && <span className="bm-badge bm-badge-danger">入库失败</span>}
                          </td>
                          <td>
                            {item.status === 'pending' && (
                              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                等待读取与整理入库...
                              </span>
                            )}
                            {item.status === 'uploading' && (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: '8px',
                                    fontSize: '12px',
                                  }}
                                >
                                  <span style={{ color: 'var(--color-primary)', fontWeight: 500 }}>
                                    {item.progressMessage || '正在读取文字、拆分段落并建立检索目录...'}
                                  </span>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                                    <span
                                      style={{
                                        color: 'var(--color-text-secondary)',
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      {Math.max(5, Math.min(99, Math.round((item.progress ?? 0.08) * 100)))}%
                                      {typeof item.elapsedSeconds === 'number' && item.elapsedSeconds > 0
                                        ? ` · ${item.elapsedSeconds}s`
                                        : ''}
                                    </span>
                                    {item.taskId && (
                                      <button
                                        type="button"
                                        onClick={() => void handleCancelUploadTask(item.taskId)}
                                        className="bm-btn bm-btn-soft bm-btn-sm"
                                        style={{ height: '22px', padding: '0 8px', fontSize: '11px' }}
                                      >
                                        取消
                                      </button>
                                    )}
                                  </div>
                                </div>
                                <div
                                  style={{
                                    width: '100%',
                                    height: '5px',
                                    borderRadius: '999px',
                                    background: 'var(--color-border)',
                                    overflow: 'hidden',
                                  }}
                                >
                                  <div
                                    style={{
                                      width: `${Math.max(5, Math.min(99, Math.round((item.progress ?? 0.08) * 100)))}%`,
                                      height: '100%',
                                      background: 'var(--color-primary)',
                                      transition: 'width 260ms ease',
                                    }}
                                  />
                                </div>
                              </div>
                            )}
                            {item.status === 'success' && (
                              <div style={{ fontSize: '12px', color: 'var(--color-text-body)' }}>
                                已收录 <strong>{item.chunksAdded ?? 0}</strong> 段资料内容
                                {item.warnings && item.warnings.length > 0 && (
                                  <div style={{ color: 'var(--color-warning-hover)', marginTop: '2px' }}>
                                    提示：{item.warnings.join('；')}
                                  </div>
                                )}
                              </div>
                            )}
                            {item.status === 'error' && (
                              <div
                                style={{
                                  fontSize: '12px',
                                  color: 'var(--color-danger)',
                                  wordBreak: 'break-word',
                                  display: 'flex',
                                  alignItems: 'center',
                                  flexWrap: 'wrap',
                                  gap: '8px',
                                }}
                              >
                                <span>{item.error}</span>
                                {canManageLlm && isEmbeddingConfigError(item.error) && (
                                  <button
                                    type="button"
                                    onClick={() => navigate('/settings?tab=llm')}
                                    className="bm-btn bm-btn-soft bm-btn-sm"
                                    style={{ height: '24px', padding: '0 8px' }}
                                  >
                                    立即配置
                                  </button>
                                )}
                                {isScannedOrCertError(item.error) && (() => {
                                  const suggested = suggestAssetSlotForFileName(item.fileName);
                                  return (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setSearchParams(
                                          suggested
                                            ? { tab: 'assets', slot: suggested.slot }
                                            : { tab: 'assets' },
                                        )
                                      }
                                      className="bm-btn bm-btn-soft bm-btn-sm"
                                      style={{ height: '24px', padding: '0 8px' }}
                                    >
                                      <FileImage size={12} />
                                      <span>
                                        {suggested
                                          ? `去「资质证照库 · ${suggested.label}」本地上传`
                                          : '去「资质证照库」本地上传'}
                                      </span>
                                    </button>
                                  );
                                })()}
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
            )}

            {/* 已收录文档清单（支持查看库内文件与单篇删除） */}
            <section className="bm-card bm-card-pad">
              <div className="bm-card-header" style={{ marginBottom: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 className="bm-section-title">
                    <FileText size={15} color="var(--color-primary)" />
                    <span>已收录文档清单</span>
                  </h3>
                  {kbDocuments.length > 0 && <span className="bm-tab-count">{kbDocuments.length}</span>}
                </div>
                <button
                  type="button"
                  onClick={() => void loadKbDocuments(selectedKb.id)}
                  disabled={kbDocsLoading}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                  title="刷新文档清单"
                >
                  <RefreshCw size={12} style={kbDocsLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                  <span>刷新</span>
                </button>
              </div>

              {kbDocsError && (
                <div
                  className="bm-callout bm-callout-danger"
                  style={{ marginBottom: '10px', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}
                >
                  <span>{kbDocsError}</span>
                  <button
                    type="button"
                    onClick={() => void loadKbDocuments(selectedKb.id)}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    重试
                  </button>
                </div>
              )}

              {kbDocsLoading && kbDocuments.length === 0 ? (
                <div className="bm-empty" style={{ padding: '24px 12px' }}>
                  <Loader2 size={18} style={{ marginBottom: '6px', animation: 'spin 1s linear infinite' }} />
                  <span style={{ fontSize: '12.5px' }}>正在读取已收录文档清单...</span>
                </div>
              ) : kbDocuments.length === 0 ? (
                <div
                  className="bm-empty"
                  style={{
                    padding: '22px 14px',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-surface-subtle)',
                    border: '1px dashed var(--color-border-strong)',
                    fontSize: '12.5px',
                  }}
                >
                  {selectedKb.doc_count > 0
                    ? '历史导入的资料未记录文件名，无法按文件列出'
                    : canUploadKb
                      ? '暂无已收录文档，请在上方上传企业资质、历史标书或产品手册'
                      : '当前知识库暂未上传资料，请联系管理员补充文档'}
                </div>
              ) : (
                <div
                  className="bm-table-wrap"
                  style={{ maxHeight: '280px', overflowY: 'auto', overflowX: 'auto', maxWidth: '100%' }}
                >
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th>文档文件名</th>
                        <th style={{ width: '110px', textAlign: 'right' }}>收录段落</th>
                        {canDeleteKb && <th style={{ width: '150px', textAlign: 'right' }}>操作</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {kbDocuments.map((doc) => {
                        const confirming = deleteDocConfirmName === doc.doc_name;
                        const isDeletingThis = deletingDocName === doc.doc_name;
                        return (
                          <tr key={doc.doc_name}>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 }}>
                                <FileText size={13} color="var(--color-text-secondary)" style={{ flexShrink: 0 }} />
                                <span
                                  style={{ fontWeight: 500, color: 'var(--color-text)', wordBreak: 'break-all' }}
                                  title={doc.doc_name}
                                >
                                  {doc.doc_name}
                                </span>
                              </div>
                            </td>
                            <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                              <span className="bm-badge bm-badge-neutral">{doc.chunks_count} 段</span>
                            </td>
                            {canDeleteKb && (
                              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                                {confirming ? (
                                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                                    <button
                                      type="button"
                                      disabled={Boolean(deletingDocName) || reindexingSelectedKb}
                                      onClick={() => void handleDeleteKbDocument(selectedKb.id, doc.doc_name)}
                                      className="bm-btn bm-btn-danger bm-btn-sm"
                                      style={{ height: '24px', padding: '0 8px' }}
                                    >
                                      {isDeletingThis ? '删除中' : '确认删除'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={Boolean(deletingDocName)}
                                      onClick={() => setDeleteDocConfirmName('')}
                                      className="bm-btn bm-btn-secondary bm-btn-sm"
                                      style={{ height: '24px', padding: '0 8px' }}
                                    >
                                      取消
                                    </button>
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={Boolean(deletingDocName) || reindexingSelectedKb}
                                    onClick={() => setDeleteDocConfirmName(doc.doc_name)}
                                    className="bm-btn bm-btn-ghost bm-btn-sm"
                                    style={{ height: '24px', padding: '0 8px', color: 'var(--color-danger)' }}
                                    title="从知识库中删除此文档"
                                  >
                                    <Trash2 size={12} />
                                    <span>删除</span>
                                  </button>
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* b) 资料检索卡片（只读成员默认展开，管理员按需展开验证） */}
            <section className={showSearchTest ? 'bm-card bm-card-pad' : 'bm-card bm-card-pad-sm'}>
              <div
                className="bm-card-header"
                style={{ marginBottom: showSearchTest ? '14px' : 0, alignItems: 'center' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 className="bm-section-title">
                    <Search size={15} color="var(--color-primary)" />
                    <span>{canUploadKb ? '检索测试' : '知识库内容检索'}</span>
                  </h3>
                </div>
                {canUploadKb && (
                  <button
                    type="button"
                    onClick={() => setShowSearchTest((prev) => !prev)}
                    aria-expanded={showSearchTest}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    {showSearchTest ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    <span>{showSearchTest ? '收起' : '展开测试'}</span>
                  </button>
                )}
              </div>

              {showSearchTest && (
                <>
              <div className="bm-filter-bar">
                <div
                  className="bm-search-box"
                  style={{
                    flex: isMobile ? '1 1 100%' : 1,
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
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      if (searchError) setSearchError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSearch();
                    }}
                    placeholder="输入关键词，如：信息安全资质、售后服务响应时间"
                    className="bm-input"
                  />
                </div>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '0 10px',
                    height: 'var(--control-height)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border-strong)',
                    background: 'var(--color-surface-subtle)',
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <span>最多显示</span>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={topK}
                    onChange={(e) => setTopK(Math.max(1, Math.min(20, Number(e.target.value) || 5)))}
                    style={{
                      width: '46px',
                      height: '24px',
                      padding: '0 6px',
                      border: '1px solid var(--color-border-strong)',
                      borderRadius: 'var(--radius-sm)',
                      fontSize: '12px',
                      background: 'var(--color-surface)',
                      color: 'var(--color-text)',
                      textAlign: 'center',
                    }}
                  />
                  <span>条</span>
                </label>
                <button
                  type="button"
                  onClick={() => void handleSearch()}
                  disabled={searching || !searchQuery.trim()}
                  className="bm-btn bm-btn-primary"
                >
                  {searching ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Search size={14} />
                  )}
                  <span>{searching ? '搜索中...' : canUploadKb ? '搜索测试' : '检索资料'}</span>
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '10px' }}>
                <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>示例查询：</span>
                {QUICK_SEARCH_EXAMPLES.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => {
                      setSearchQuery(example);
                      void handleSearch(example);
                    }}
                    className="bm-quick-chip"
                    style={{ fontSize: '12px', padding: '3px 10px' }}
                  >
                    {example}
                  </button>
                ))}
              </div>

              {searchError && (
                <div
                  className="bm-callout bm-callout-danger"
                  style={{
                    marginTop: '12px',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ flex: '1 1 240px', minWidth: 0 }}>{searchError}</span>
                  {canManageLlm && isEmbeddingConfigError(searchError) && (
                    <button
                      type="button"
                      onClick={() => navigate('/settings?tab=llm')}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                    >
                      去配置
                    </button>
                  )}
                </div>
              )}

              {searchResults !== null && (
                <div style={{ marginTop: '16px' }}>
                  <div
                    style={{
                      fontSize: '13px',
                      fontWeight: 600,
                      color: 'var(--color-text-body)',
                      marginBottom: '10px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <span>匹配到的资料段落</span>
                    <span className="bm-badge bm-badge-neutral">共找到 {searchResults.length} 段</span>
                  </div>

                  {searchResults.length === 0 ? (
                    <div
                      className="bm-empty"
                      style={{
                        padding: '24px 16px',
                        borderRadius: 'var(--radius-md)',
                        background: 'var(--color-surface-subtle)',
                        border: '1px dashed var(--color-border-strong)',
                        fontSize: '13px',
                      }}
                    >
                      {selectedKb.doc_count === 0
                        ? canUploadKb
                          ? '当前知识库还没有上传过资料，请先在上方上传文件后再试'
                          : '当前知识库暂未录入资料，请联系管理员上传文档'
                        : canUploadKb
                          ? '没找到匹配度较高的段落，可换个关键词试试，或补充上传相关资料'
                          : '没找到匹配度较高的段落，可换个关键词试试'}
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {searchResults.map((item, idx) => {
                        const source = item.metadata?.source || '未知来源文件';
                        const scoreValue = typeof item.score === 'number' ? item.score : 0;
                        return (
                          <div
                            key={`${idx}-${source}`}
                            style={{
                              padding: '12px 14px',
                              borderRadius: 'var(--radius-md)',
                              border: '1px solid var(--color-border)',
                              background: 'var(--color-surface)',
                            }}
                          >
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                marginBottom: '8px',
                                gap: '8px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                                <span className="bm-badge bm-badge-primary">#{idx + 1}</span>
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px',
                                    fontSize: '13px',
                                    fontWeight: 600,
                                    color: 'var(--color-text)',
                                    wordBreak: 'break-all',
                                  }}
                                >
                                  <FileText size={13} color="var(--color-text-secondary)" />
                                  {source}
                                </span>
                              </div>
                              <span className="bm-badge bm-badge-success" style={{ fontVariantNumeric: 'tabular-nums' }}>
                                匹配度 {scoreValue > 1 ? Math.round(scoreValue) : Math.round(Math.max(0, scoreValue) * 100)}%
                              </span>
                            </div>
                            <div
                              style={{
                                fontSize: '13px',
                                lineHeight: 1.65,
                                color: 'var(--color-text-body)',
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                background: 'var(--color-surface-subtle)',
                                padding: '10px 12px',
                                borderRadius: 'var(--radius-sm)',
                                border: '1px solid var(--color-border)',
                                maxHeight: '220px',
                                overflow: 'auto',
                              }}
                            >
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
            </section>
          </div>
        ) : (
          <section className="bm-card bm-empty" style={{ padding: isMobile ? '36px 16px' : '64px 24px' }}>
            <BookOpen size={40} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              {knowledgeBases.length > 0
                ? '请选择一个知识库'
                : canCreateKb
                  ? '新建一个知识库，上传文字版资料'
                  : '知识库暂未建立'}
            </div>
            {!canCreateKb && knowledgeBases.length === 0 && (
              <div style={{ fontSize: '13px', maxWidth: '520px', lineHeight: 1.6 }}>
                管理员上传资料后，可在此检索并在编标时自动引用
              </div>
            )}
            {canCreateKb && <div style={{ height: '12px' }} />}
            {canCreateKb && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => {
                    setKbSidebarCollapsed(false);
                    setShowCreateForm(true);
                  }}
                  className="bm-btn bm-btn-primary"
                >
                  <Plus size={15} />
                  <span>新建知识库</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSearchParams({ tab: 'assets' })}
                  className="bm-btn bm-btn-secondary"
                >
                  <FileImage size={14} />
                  <span>去资质证照库上传扫描件</span>
                </button>
              </div>
            )}
          </section>
        )}
      </div>
        );
      })()}
        </>
      )}
    </div>
  );
}
