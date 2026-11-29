import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  BookOpen,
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
  Sparkles,
  ArrowRight,
  FolderOpen,
  Settings,
  X,
  ChevronDown,
  ChevronRight,
  Lock,
} from 'lucide-react';
import {
  knowledgeApi,
  llmApi,
  getApiErrorMessage,
  type EmbeddingConfigResponse,
  type KnowledgeBaseItem,
  type KnowledgeSearchResult,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import { getProjectWorkflowState } from '../utils/workflow';

const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.doc', '.txt', '.md', '.html'];

const QUICK_KB_SUGGESTIONS = ['公司资质与业绩库', '历史优秀标书库', '产品参数与技术手册'];
const QUICK_SEARCH_EXAMPLES = ['信息安全资质', '售后服务响应时间', '类似项目业绩'];

interface UploadQueueItem {
  id: string;
  fileName: string;
  fileSize: number;
  status: 'pending' | 'uploading' | 'success' | 'error';
  chunksAdded?: number;
  warnings?: string[];
  error?: string;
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
  const navigate = useNavigate();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const generateStepAccess = getProjectWorkflowState(currentProject).getStep(2);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseItem[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedKbId, setSelectedKbId] = useState<string>('');

  const [embeddingConfig, setEmbeddingConfig] = useState<EmbeddingConfigResponse | null>(null);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newKbName, setNewKbName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [deleteConfirmId, setDeleteConfirmId] = useState<string>('');
  const [deletingId, setDeletingId] = useState<string>('');

  const [isDragging, setIsDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadQueue, setUploadQueue] = useState<UploadQueueItem[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [topK, setTopK] = useState<number>(5);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<KnowledgeSearchResult[] | null>(null);
  const [kbFilter, setKbFilter] = useState('');
  const [showUsageGuide, setShowUsageGuide] = useState(false);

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
      setListLoading(false);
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
    void loadKnowledgeBases();
    void loadEmbeddingConfig();
  }, [loadKnowledgeBases, loadEmbeddingConfig]);

  // 切换知识库时清空旧的检索与上传队列，避免跨库混淆
  const handleSelectKb = (kbId: string) => {
    if (kbId === selectedKbId) return;
    setSelectedKbId(kbId);
    setDeleteConfirmId('');
    setSearchResults(null);
    setSearchError(null);
    if (!uploading) {
      setUploadQueue([]);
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
      setSearchResults(null);
      setSearchError(null);
      setUploadQueue([]);
      await loadKnowledgeBases(res.data.id);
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
        setUploadQueue([]);
      }
      await loadKnowledgeBases();
    } catch (err: unknown) {
      setListError(getApiErrorMessage(err, '删除知识库失败'));
    } finally {
      setDeletingId('');
    }
  };

  const processUploadFiles = async (files: FileList | File[]) => {
    if (!selectedKb) return;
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

    setUploadQueue((prev) => [...initialItems, ...prev]);
    setUploading(true);

    const targetKbId = selectedKb.id;
    let latestTotalDocs: number | null = null;

    for (let i = 0; i < fileArray.length; i += 1) {
      const item = initialItems[i];
      if (item.status === 'error') continue;

      setUploadQueue((prev) =>
        prev.map((q) => (q.id === item.id ? { ...q, status: 'uploading' } : q)),
      );

      try {
        const res = await knowledgeApi.upload(targetKbId, fileArray[i]);
        latestTotalDocs = res.data.total_docs;
        setUploadQueue((prev) =>
          prev.map((q) =>
            q.id === item.id
              ? {
                  ...q,
                  status: 'success',
                  chunksAdded: res.data.chunks_added,
                  warnings: res.data.warnings,
                }
              : q,
          ),
        );
        // 实时同步左侧列表的切片计数
        setKnowledgeBases((prev) =>
          prev.map((kb) =>
            kb.id === targetKbId ? { ...kb, doc_count: res.data.total_docs } : kb,
          ),
        );
      } catch (err: unknown) {
        const errMsg = getApiErrorMessage(err, '文档解析或向量入库失败');
        setUploadQueue((prev) =>
          prev.map((q) =>
            q.id === item.id ? { ...q, status: 'error', error: errMsg } : q,
          ),
        );
      }
    }

    setUploading(false);
    if (latestTotalDocs !== null) {
      void loadKnowledgeBases(targetKbId);
    }
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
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
          <h2 className="bm-page-title">企业知识库</h2>
          <p className="bm-page-subtitle">
            沉淀公司资质、历史优秀标书、项目业绩与产品参数手册，为 AI 投标正文生成提供真实依据
          </p>
        </div>

        <div className="bm-page-header-actions" style={{ flexWrap: 'wrap' }}>
          {embeddingConfig && (
            <span
              className={`bm-badge ${needsEmbeddingKey ? 'bm-badge-warning' : 'bm-badge-success'}`}
              style={{ height: '30px', padding: '0 10px' }}
            >
              <Database size={13} />
              <span>
                在线 API · <strong>{embeddingConfig.model || '未设置'}</strong>
              </span>
            </span>
          )}
          <button
            type="button"
            onClick={() => navigate('/settings?tab=llm')}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <Settings size={13} />
            <span>配置向量模型</span>
          </button>
        </div>
      </div>

      {/* 渐进式披露：单行可展开用途提示 */}
      <div
        className="bm-card"
        style={{
          padding: '10px 14px',
          background: 'var(--color-surface)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
          }}
        >
          <button
            type="button"
            onClick={() => setShowUsageGuide((prev) => !prev)}
            aria-expanded={showUsageGuide}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              color: 'var(--color-text-body)',
              fontSize: '13px',
              textAlign: 'left',
              flex: 1,
              minWidth: 0,
            }}
          >
            <Sparkles size={14} color="var(--color-primary)" style={{ flexShrink: 0 }} />
            <span style={{ fontWeight: 600, color: 'var(--color-text)', flexShrink: 0 }}>使用说明</span>
            <span
              style={{
                color: 'var(--color-text-secondary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              上传企业资料并在「投标生成」选用 A/B 模式，系统将自动检索并引用真实业绩与技术指标
            </span>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                color: 'var(--color-primary)',
                fontSize: '12px',
                fontWeight: 500,
                flexShrink: 0,
                marginLeft: 'auto',
              }}
            >
              {showUsageGuide ? '收起' : '展开详情'}
              {showUsageGuide ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </button>
        </div>

        {showUsageGuide && (
          <div
            style={{
              marginTop: '10px',
              paddingTop: '10px',
              borderTop: '1px solid var(--color-border)',
              fontSize: '13px',
              color: 'var(--color-text-body)',
              lineHeight: 1.65,
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              flexWrap: 'wrap',
            }}
          >
            <span>上传公司资质证明、类似项目业绩、产品参数手册或历史优秀标书后，在「投标生成」阶段选择</span>
            <span className="bm-badge bm-badge-success">A 模式（知识库+大纲）</span>
            <span>或</span>
            <span className="bm-badge bm-badge-primary">B 模式（纯知识库）</span>
            <span>时，系统会自动检索并引用其中的真实数据、技术指标与成功案例，显著降低 AI 编造风险。</span>
          </div>
        )}
      </div>

      {/* 未配置 Embedding API Key 醒目警告条 */}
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
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1, minWidth: '240px' }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              <strong>尚未配置 Embedding 向量模型 API Key：</strong>
              当前向量化模式为在线 API
              {embeddingConfig?.model ? (
                <>
                  （
                  <code
                    style={{
                      background: 'rgba(217, 119, 6, 0.12)',
                      padding: '1px 5px',
                      borderRadius: '4px',
                      fontFamily: 'var(--font-mono)',
                      fontSize: '12px',
                    }}
                  >
                    {embeddingConfig.model}
                  </code>
                  ）
                </>
              ) : null}
              ，文档切片向量化与语义检索需要先前往设置填写 OpenAI 兼容接口的 API Key 并获取模型列表。
            </div>
          </div>
          <button
            type="button"
            onClick={() => navigate('/settings?tab=llm')}
            className="bm-btn bm-btn-secondary bm-btn-sm"
            style={{ flexShrink: 0 }}
          >
            <span>前往配置 Embedding 模型</span>
            <ArrowRight size={13} />
          </button>
        </div>
      )}

      {/* 顶部精炼 KPI 概览 */}
      <div className="bm-kpi-grid bm-kpi-grid-3">
        <div className="bm-kpi-card bm-kpi-accent-primary">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">知识库总数</span>
            <span
              className="bm-kpi-icon"
              style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}
            >
              <FolderOpen size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{knowledgeBases.length}</div>
          <div className="bm-kpi-meta">
            {selectedKb ? `当前选中：${selectedKb.name}` : '按资质、标书、手册分类沉淀'}
          </div>
        </div>

        <div className="bm-kpi-card bm-kpi-accent-success">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">已入库知识切片</span>
            <span
              className="bm-kpi-icon"
              style={{ background: 'var(--color-success-light)', color: 'var(--color-success)' }}
            >
              <FileText size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{totalChunks}</div>
          <div className="bm-kpi-meta">
            {selectedKb ? `当前知识库包含 ${selectedKb.doc_count} 个切片` : '上传文档后自动分块并向量化'}
          </div>
        </div>

        <div
          className={`bm-kpi-card ${
            needsEmbeddingKey ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'
          }`}
        >
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">向量化服务</span>
            <span
              className="bm-kpi-icon"
              style={{
                background: needsEmbeddingKey ? 'var(--color-warning-light)' : 'var(--color-surface-muted)',
                color: needsEmbeddingKey ? 'var(--color-warning)' : 'var(--color-text-secondary)',
              }}
            >
              <Database size={15} />
            </span>
          </div>
          <div
            className="bm-kpi-value"
            style={{ fontSize: '18px', lineHeight: 1.45, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            title={embeddingConfig?.model || '未检测'}
          >
            {embeddingConfig
              ? needsEmbeddingKey
                ? '待配置 Key'
                : '在线 API 就绪'
              : '未检测到配置'}
          </div>
          <div className="bm-kpi-meta" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {embeddingConfig?.model ? `模型：${embeddingConfig.model}` : '点击右上角配置向量模型'}
          </div>
        </div>
      </div>

      {/* 主工作区：左侧知识库列表 + 右侧上传与检索 */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '308px minmax(0, 1fr)',
          gap: '18px',
          alignItems: 'start',
        }}
      >
        {/* 左侧栏：知识库列表 */}
        <section className="bm-card bm-card-pad-sm">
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
            </div>
          </div>

          {knowledgeBases.length > 0 && (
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
                        {kb.doc_count} 个切片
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
                          gap: '8px',
                        }}
                      >
                        <span style={{ fontSize: '12px', color: 'var(--color-danger)', fontWeight: 500 }}>
                          确认删除此库及向量？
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
              <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)', margin: 0 }}>
                    {selectedKb.name}
                  </h3>
                  <span className="bm-badge bm-badge-success">共 {selectedKb.doc_count} 个知识切片</span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                  创建时间：{formatDateTime(selectedKb.created_at)}
                  {selectedKb.collection_name ? ` · 向量集合：${selectedKb.collection_name}` : ''}
                </div>
              </div>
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
            </section>

            {/* a) 文档上传入库卡片 */}
            <section className="bm-card bm-card-pad">
              <div className="bm-card-header">
                <div>
                  <h3 className="bm-section-title">
                    <Upload size={15} color="var(--color-primary)" />
                    <span>文档上传与切片入库</span>
                  </h3>
                  <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                    支持批量上传 .pdf、.docx、.doc、.txt、.md、.html，自动解析分段并写入向量索引
                  </p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {uploadQueue.length > 0 && !uploading && (
                    <button
                      type="button"
                      onClick={() => setUploadQueue([])}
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
                  <>
                    <Loader2
                      size={26}
                      color="var(--color-primary)"
                      style={{ margin: '0 auto 8px', animation: 'spin 1s linear infinite' }}
                    />
                    <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-primary-hover)' }}>
                      正在解析与向量化入库，请稍候...
                    </div>
                  </>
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
                <div className="bm-table-wrap" style={{ marginTop: '14px' }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th>文档名称</th>
                        <th style={{ width: '110px' }}>状态</th>
                        <th>切片与解析结果</th>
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
                            {item.status === 'uploading' && <span className="bm-badge bm-badge-primary">向量化中</span>}
                            {item.status === 'success' && <span className="bm-badge bm-badge-success">入库成功</span>}
                            {item.status === 'error' && <span className="bm-badge bm-badge-danger">入库失败</span>}
                          </td>
                          <td>
                            {item.status === 'pending' && (
                              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                等待解析与向量入库...
                              </span>
                            )}
                            {item.status === 'uploading' && (
                              <span style={{ fontSize: '12px', color: 'var(--color-primary)' }}>
                                正在提取文本、智能分块并调用 Embedding 向量化...
                              </span>
                            )}
                            {item.status === 'success' && (
                              <div style={{ fontSize: '12px', color: 'var(--color-text-body)' }}>
                                新增 <strong>{item.chunksAdded ?? 0}</strong> 个知识切片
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

            {/* b) 检索召回测试卡片 */}
            <section className="bm-card bm-card-pad">
              <div className="bm-card-header">
                <div>
                  <h3 className="bm-section-title">
                    <Search size={15} color="var(--color-primary)" />
                    <span>语义检索召回测试</span>
                  </h3>
                  <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                    输入招投标常用查询词，验证上传文档是否已被成功索引并准确召回
                  </p>
                </div>
              </div>

              <div className="bm-filter-bar">
                <div className="bm-search-box" style={{ flex: 1, minWidth: '220px' }}>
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
                    placeholder="输入查询语句，如：信息安全资质、售后服务响应时间"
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
                  <span>Top K</span>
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
                  <span>{searching ? '检索中...' : '检索测试'}</span>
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
                    <span>召回结果</span>
                    <span className="bm-badge bm-badge-neutral">共命中 {searchResults.length} 条片段</span>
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
                        ? '当前知识库尚无切片，请先在上方上传文档后再测试检索'
                        : '未检索到高度相关的片段，可尝试更换关键词或上传更多相关资料'}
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
                                相关度 {scoreValue.toFixed(4)}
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
            </section>
          </div>
        ) : (
          <section className="bm-card bm-empty" style={{ padding: '64px 24px' }}>
            <BookOpen size={40} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              请先在左侧选择或新建一个企业知识库
            </div>
            <div style={{ fontSize: '13px', marginBottom: '18px' }}>
              建议按用途分类建立知识库，例如「公司资质与业绩库」「历史优秀标书库」「产品参数手册」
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
    </div>
  );
}
