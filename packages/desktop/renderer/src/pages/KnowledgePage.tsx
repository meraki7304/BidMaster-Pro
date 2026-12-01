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
  Database,
  ArrowRight,
  FolderOpen,
  Settings,
  X,
  Lock,
  ChevronDown,
  ChevronUp,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import {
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
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';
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

async function pollKbUploadTaskInBackground(
  taskId: string,
  itemId: string,
  targetKbId: string,
): Promise<{ status: 'completed' | 'cancelled' | 'failed'; totalDocs?: number }> {
  if (activeKbPollTaskIds.has(taskId)) {
    return { status: 'completed' };
  }
  activeKbPollTaskIds.add(taskId);
  try {
    while (true) {
      let task: BackgroundTaskResponse;
      try {
        const res = await tasksApi.get(taskId);
        task = res.data;
      } catch (err: unknown) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status === 404) {
          patchKnowledgeUploadSnapshot((prev) => ({
            ...prev,
            uploadQueue: (prev.uploadQueue || []).map((q) =>
              q.id === itemId || q.taskId === taskId
                ? { ...q, status: 'error', error: '上传任务已失效或被清理' }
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
  const [companySlots, setCompanySlots] = useState<AssetSlotMeta[]>(FALLBACK_STANDARD_ASSET_SLOTS);
  const [companyPlaceholders, setCompanyPlaceholders] = useState<PlaceholderSpec[]>(
    FALLBACK_PLACEHOLDER_SPECS,
  );

  const [embeddingConfig, setEmbeddingConfig] = useState<EmbeddingConfigResponse | null>(null);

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
  const [showSearchTest, setShowSearchTest] = useState(false);

  const selectedKb = knowledgeBases.find((kb) => kb.id === selectedKbId) || null;
  const totalChunks = useMemo(
    () => knowledgeBases.reduce((sum, kb) => sum + (kb.doc_count || 0), 0),
    [knowledgeBases],
  );
  const filteredKnowledgeBases = useMemo(() => {
    const keyword = kbFilter.trim().toLowerCase();
    if (!keyword) return knowledgeBases;
    return knowledgeBases.filter((kb) => kb.name.toLowerCase().includes(keyword));
  }, [knowledgeBases, kbFilter]);

  const needsEmbeddingKey = embeddingConfig !== null && !embeddingConfig.has_api_key;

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
    } catch {
      // 企业档案接口受限或暂未就绪时不阻塞知识库浏览
    } finally {
      setCompanyProfilesLoading(false);
    }
  }, []);

  const loadEmbeddingConfig = useCallback(async () => {
    try {
      const res = await llmApi.getEmbeddingConfig();
      setEmbeddingConfig(res.data);
    } catch {
      // Embedding 配置接口不可用时不阻塞知识库浏览
    }
  }, []);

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
      setSuggestKbNotice(`归类助手已为您定位到推荐知识库「${matched.name}」，可直接拖拽文档入库。`);
    } else {
      setKbSidebarCollapsed(false);
      setShowCreateForm(true);
      setNewKbName(suggest);
      setCreateError(null);
      setSuggestKbNotice(`归类助手建议新建知识库「${suggest}」，已在左侧为您预填名称，确认创建后即可上传文档。`);
    }
  }, [activeTab, kbListLoaded, parsedQuery.suggestKb, knowledgeBases]);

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
    if (!selectedKb) return;
    const currentSnap = useTaskStore
      .getState()
      .getPageSnapshot<KnowledgeUploadSnapshot>(KNOWLEDGE_UPLOAD_SNAPSHOT_KEY);
    if (currentSnap?.uploading) return;

    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    const batchId = Date.now();
    const initialItems: UploadQueueItem[] = fileArray.map((file, idx) => {
      const ext = getFileExt(file.name);
      const valid = ALLOWED_EXTENSIONS.includes(ext);
      return {
        id: `${batchId}-${idx}-${file.name}`,
        fileName: file.name,
        fileSize: file.size,
        status: valid ? 'pending' : 'error',
        error: valid
          ? undefined
          : `不支持的文件格式 (${ext || '无扩展名'})，仅支持 ${ALLOWED_EXTENSIONS.join(' / ')}`,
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
          const errMsg = getApiErrorMessage(err, '文档解析或向量入库失败');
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
      }
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (uploading) {
      e.target.value = '';
      return;
    }
    if (e.target.files && e.target.files.length > 0) {
      void processUploadFiles(e.target.files);
      e.target.value = '';
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (!selectedKb || uploading) return;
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
          <h2 className="bm-page-title">企业资料与知识库</h2>
          <p className="bm-page-subtitle">
            统一管理文档知识库、企业基础档案与证照原件库，拿不准存放位置可随时点击右下角悬浮助手一键判定
          </p>
        </div>

        <div className="bm-page-header-actions" style={{ flexWrap: 'wrap', gap: '8px' }}>
          {activeTab === 'kb' ? (
            <>
              <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                共 {knowledgeBases.length} 个知识库 · {totalChunks} 段资料
              </span>
              <span
                className={`bm-badge ${
                  needsEmbeddingKey
                    ? 'bm-badge-warning'
                    : embeddingConfig
                      ? 'bm-badge-success'
                      : 'bm-badge-neutral'
                }`}
                title={embeddingConfig?.model ? `当前检索模型：${embeddingConfig.model}` : '未检测到检索模型配置'}
                style={{ maxWidth: isMobile ? '100%' : '240px', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                <Database size={12} style={{ flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {embeddingConfig
                    ? needsEmbeddingKey
                      ? '检索模型待填密钥'
                      : `检索模型已就绪${embeddingConfig.model ? ` · ${embeddingConfig.model}` : ''}`
                    : '未配置检索模型'}
                </span>
              </span>
              <Tooltip
                title="配置资料检索模型"
                content="前往「平台设置 → 模型配置」配置检索模型与密钥"
              >
                <button
                  type="button"
                  onClick={() => navigate('/settings?tab=llm')}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Settings size={13} />
                  <span>配置资料检索模型</span>
                </button>
              </Tooltip>
            </>
          ) : (
            <>
              <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {companyProfiles.length} 份企业档案 · {totalCompanyAssets} 份证照原件
              </span>
              {totalExpiredAssets > 0 && (
                <button
                  type="button"
                  onClick={() => handleTabChange('assets')}
                  className="bm-badge bm-badge-danger"
                  style={{ cursor: 'pointer' }}
                >
                  <AlertTriangle size={11} />
                  <span>{totalExpiredAssets} 份证照已过期</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* 顶部三功能分区页签（与 URL ?tab=kb|profile|assets 双向同步） */}
      <div
        className="bm-tabs-underline bm-scroll-tabs"
        role="tablist"
        aria-label="企业资料与知识库功能切换"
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
          <span>文档知识库 (RAG)</span>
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
          <span>企业证照原件库</span>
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
          <PageHelpGuide id="knowledge-help-guide" moduleKey="knowledge" />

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
              请前往「平台设置 → 模型配置」填写密钥后再上传文档。
            </div>
          </div>
          <button
            type="button"
            onClick={() => navigate('/settings?tab=llm')}
            className="bm-btn bm-btn-secondary bm-btn-sm"
            style={{ flexShrink: 0 }}
          >
            <span>去配置</span>
            <ArrowRight size={13} />
          </button>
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
                    <span className="bm-tab-count">{knowledgeBases.length}</span>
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
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                    >
                      <RefreshCw size={13} style={listLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                    </button>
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
                    {selectedKb && (
                      <button
                        type="button"
                        onClick={() => setKbSidebarCollapsed(true)}
                        title="收起左侧列表，扩大右侧操作区"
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
          {showCreateForm && (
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
                <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>新建企业知识库</span>
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateForm(false);
                    setCreateError(null);
                  }}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '24px', height: '24px' }}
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
                暂无企业知识库
              </div>
              <div style={{ fontSize: '12px', marginBottom: '14px' }}>
                创建第一个知识库并上传企业资质或历史标书
              </div>
              <button
                type="button"
                onClick={() => setShowCreateForm(true)}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Plus size={14} />
                <span>新建知识库</span>
              </button>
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
                    onClick={() => handleSelectKb(kb.id)}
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
                      {!confirmingDelete && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteConfirmId(kb.id);
                          }}
                          title="删除知识库"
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

                    {confirmingDelete && (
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
                            disabled={isDeleting}
                            className="bm-btn bm-btn-danger bm-btn-sm"
                            style={{ height: '26px', padding: '0 8px' }}
                          >
                            {isDeleting ? '删除中' : '确认'}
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
                        onChange={(e) => {
                          setSelectedKbId(e.target.value);
                          setSearchResults(null);
                          setSearchError(null);
                        }}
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
                  <span className="bm-badge bm-badge-success">已收录 {selectedKb.doc_count} 段资料</span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                  创建时间：{formatDateTime(selectedKb.created_at)}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', maxWidth: '100%' }}>
                <span
                  className={`bm-badge ${currentProject ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                  style={{ maxWidth: isMobile ? '100%' : '200px', overflow: 'hidden', textOverflow: 'ellipsis' }}
                  title={currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
                >
                  {currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
                </span>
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

            {/* a) 文档上传入库卡片 */}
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
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => {
                      if (!uploading) fileInputRef.current?.click();
                    }}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    {uploading ? (
                      <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Upload size={13} />
                    )}
                    <span>{uploading ? '入库处理中...' : '选择文件上传'}</span>
                  </button>
                </div>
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
                onClick={() => {
                  if (!uploading) fileInputRef.current?.click();
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!uploading) setIsDragging(true);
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
                  cursor: uploading ? 'not-allowed' : 'pointer',
                  transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                  opacity: uploading ? 0.75 : 1,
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
                      点击此处或将文档拖拽至框内上传
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                      支持 PDF / Word (.docx, .doc) / TXT / Markdown / HTML 批量导入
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
                                {item.error?.includes('Embedding') && (
                                  <button
                                    type="button"
                                    onClick={() => navigate('/settings?tab=llm')}
                                    className="bm-btn bm-btn-soft bm-btn-sm"
                                    style={{ height: '24px', padding: '0 8px' }}
                                  >
                                    立即配置
                                  </button>
                                )}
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

            {/* b) 搜索效果测试卡片（默认折叠，按需展开验证） */}
            <section className={showSearchTest ? 'bm-card bm-card-pad' : 'bm-card bm-card-pad-sm'}>
              <div
                className="bm-card-header"
                style={{ marginBottom: showSearchTest ? '14px' : 0, alignItems: 'center' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 className="bm-section-title">
                    <Search size={15} color="var(--color-primary)" />
                    <span>资料检索效果测试（可选验证）</span>
                  </h3>
                  {!showSearchTest && searchResults !== null && (
                    <span className="bm-badge bm-badge-neutral">上次命中 {searchResults.length} 段</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setShowSearchTest((prev) => !prev)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  {showSearchTest ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  <span>{showSearchTest ? '收起' : '展开测试'}</span>
                </button>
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
                  <span>{searching ? '搜索中...' : '搜索测试'}</span>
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
                  <span>{searchError}</span>
                  {searchError.includes('Embedding') && (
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
                        ? '当前知识库还没有上传过资料，请先在上方上传文件后再试'
                        : '没找到匹配度较高的段落，可换个关键词试试，或补充上传相关资料'}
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
              {isMobile ? '请先在上方选择或新建一个企业知识库' : '请先在左侧选择或新建一个企业知识库'}
            </div>
            <div style={{ fontSize: '13px', marginBottom: '18px' }}>
              按资质、业绩或历史标书分类创建，便于写作时引用
            </div>
            <button
              type="button"
              onClick={() => setShowCreateForm(true)}
              className="bm-btn bm-btn-primary"
            >
              <Plus size={15} />
              <span>立即新建知识库</span>
            </button>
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
