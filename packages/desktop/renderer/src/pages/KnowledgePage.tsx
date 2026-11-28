import { useState, useEffect, useCallback, useRef } from 'react';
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
} from 'lucide-react';
import {
  knowledgeApi,
  llmApi,
  getApiErrorMessage,
  type EmbeddingConfigResponse,
  type KnowledgeBaseItem,
  type KnowledgeSearchResult,
} from '../services/api';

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

function isLocalEndpoint(apiBase: string): boolean {
  if (!apiBase) return false;
  try {
    const normalized = /^https?:\/\//i.test(apiBase) ? apiBase : `http://${apiBase}`;
    const host = new URL(normalized).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(host);
  } catch {
    return false;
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
  const navigate = useNavigate();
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

  const selectedKb = knowledgeBases.find((kb) => kb.id === selectedKbId) || null;

  const needsEmbeddingKey =
    embeddingConfig !== null &&
    !isLocalEndpoint(embeddingConfig.api_base) &&
    !embeddingConfig.has_api_key;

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
    <div className="page-fade-in">
      {/* 顶部标题区 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: '18px',
          gap: '16px',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h2 style={{ fontSize: '24px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <BookOpen size={24} color="#059669" />
            企业知识库
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
            沉淀公司资质、历史优秀标书、类似项目业绩与产品参数手册，为 AI 投标正文生成提供真实依据
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {embeddingConfig && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '6px 12px',
                borderRadius: '8px',
                background: needsEmbeddingKey ? '#fffbeb' : '#f0fdf4',
                border: `1px solid ${needsEmbeddingKey ? '#fde68a' : '#bbf7d0'}`,
                fontSize: '12px',
                color: needsEmbeddingKey ? '#92400e' : '#166534',
              }}
            >
              <Database size={13} />
              <span>
                向量模型：
                {isLocalEndpoint(embeddingConfig.api_base) ? 'Ollama 本地' : '在线 API'} ·{' '}
                <strong>{embeddingConfig.model || '未设置'}</strong>
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => navigate('/settings?tab=llm')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '7px 12px',
              borderRadius: '8px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface)',
              color: 'var(--color-text)',
              fontSize: '12px',
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            <Settings size={13} />
            配置向量模型
          </button>
        </div>
      </div>

      {/* 用途说明条 */}
      <div
        style={{
          marginBottom: needsEmbeddingKey ? '12px' : '20px',
          padding: '12px 16px',
          borderRadius: '10px',
          background: 'linear-gradient(135deg, #ecfdf5 0%, #eff6ff 100%)',
          border: '1px solid #a7f3d0',
          display: 'flex',
          alignItems: 'flex-start',
          gap: '10px',
          fontSize: '13px',
          color: '#0f172a',
          lineHeight: 1.6,
        }}
      >
        <Sparkles size={17} color="#059669" style={{ flexShrink: 0, marginTop: '3px' }} />
        <div>
          <strong>知识库如何使用：</strong>
          上传公司资质证明、类似项目业绩、产品参数手册或历史优秀标书后，在「投标生成」阶段选择{' '}
          <span
            style={{
              padding: '1px 6px',
              borderRadius: '4px',
              background: '#d1fae5',
              color: '#065f46',
              fontWeight: 600,
              fontSize: '12px',
            }}
          >
            A 模式（知识库+大纲）
          </span>{' '}
          或{' '}
          <span
            style={{
              padding: '1px 6px',
              borderRadius: '4px',
              background: '#dbeafe',
              color: '#1e40af',
              fontWeight: 600,
              fontSize: '12px',
            }}
          >
            B 模式（纯知识库）
          </span>{' '}
          时，系统会自动检索并引用其中的真实数据、技术指标与成功案例，显著降低 AI 编造风险。
        </div>
      </div>

      {/* 未配置 Embedding API Key 醒目温和黄色提示条 */}
      {needsEmbeddingKey && (
        <div
          style={{
            marginBottom: '20px',
            padding: '12px 16px',
            borderRadius: '10px',
            background: '#fffbeb',
            border: '1px solid #fcd34d',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '14px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1, minWidth: '240px' }}>
            <AlertTriangle size={18} color="#d97706" style={{ flexShrink: 0, marginTop: '2px' }} />
            <div style={{ fontSize: '13px', color: '#92400e', lineHeight: 1.55 }}>
              <strong>尚未配置 Embedding 向量模型 API Key：</strong>
              当前向量化模式为在线 API
              {embeddingConfig?.model ? (
                <>
                  （
                  <code style={{ background: '#fef3c7', padding: '1px 5px', borderRadius: '4px' }}>
                    {embeddingConfig.model}
                  </code>
                  ）
                </>
              ) : null}
              ，文档切片向量化与语义检索需要先前往设置填写 OpenAI 兼容接口的 API Key 并获取模型列表，或切换为本机 Ollama 服务。
            </div>
          </div>
          <button
            type="button"
            onClick={() => navigate('/settings?tab=llm')}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              borderRadius: '8px',
              border: 'none',
              background: '#d97706',
              color: 'white',
              fontSize: '13px',
              fontWeight: 600,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            前往配置 Embedding 模型
            <ArrowRight size={14} />
          </button>
        </div>
      )}

      {/* 主工作区：左侧知识库列表 + 右侧上传与检索 */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '300px 1fr',
          gap: '20px',
          alignItems: 'start',
        }}
      >
        {/* 左侧栏：知识库列表 */}
        <div
          style={{
            background: 'var(--color-surface)',
            borderRadius: '12px',
            padding: '18px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '12px',
            }}
          >
            <div style={{ fontSize: '14px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span>知识库列表</span>
              <span
                style={{
                  fontSize: '11px',
                  padding: '1px 7px',
                  borderRadius: '999px',
                  background: '#f1f5f9',
                  color: '#64748b',
                }}
              >
                {knowledgeBases.length}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                onClick={() => {
                  void loadKnowledgeBases();
                  void loadEmbeddingConfig();
                }}
                disabled={listLoading}
                title="刷新列表"
                style={{
                  padding: '5px',
                  borderRadius: '6px',
                  border: '1px solid var(--color-border)',
                  background: '#f8fafc',
                  color: '#64748b',
                  cursor: listLoading ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <RefreshCw size={13} style={listLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowCreateForm((prev) => !prev);
                  setCreateError(null);
                }}
                style={{
                  padding: '5px 10px',
                  borderRadius: '6px',
                  border: 'none',
                  background: '#059669',
                  color: 'white',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                }}
              >
                <Plus size={13} />
                新建
              </button>
            </div>
          </div>

          {/* 新建知识库内联表单 */}
          {showCreateForm && (
            <div
              style={{
                marginBottom: '14px',
                padding: '12px',
                borderRadius: '8px',
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <span style={{ fontSize: '12px', fontWeight: 600, color: '#334155' }}>新建企业知识库</span>
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateForm(false);
                    setCreateError(null);
                  }}
                  style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '2px' }}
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
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  fontSize: '13px',
                  background: 'white',
                  boxSizing: 'border-box',
                }}
              />
              <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '8px' }}>
                {QUICK_KB_SUGGESTIONS.map((name) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => setNewKbName(name)}
                    style={{
                      fontSize: '11px',
                      padding: '2px 7px',
                      borderRadius: '4px',
                      border: '1px solid #e2e8f0',
                      background: 'white',
                      color: '#475569',
                      cursor: 'pointer',
                    }}
                  >
                    + {name}
                  </button>
                ))}
              </div>
              {createError && (
                <div style={{ fontSize: '11px', color: '#dc2626', marginTop: '6px' }}>{createError}</div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateForm(false);
                    setCreateError(null);
                  }}
                  style={{
                    padding: '5px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    background: 'white',
                    color: '#64748b',
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateKb()}
                  disabled={creating || !newKbName.trim()}
                  style={{
                    padding: '5px 12px',
                    borderRadius: '6px',
                    border: 'none',
                    background: creating || !newKbName.trim() ? '#94a3b8' : '#059669',
                    color: 'white',
                    fontSize: '12px',
                    fontWeight: 500,
                    cursor: creating || !newKbName.trim() ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  {creating && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                  {creating ? '创建中...' : '确认创建'}
                </button>
              </div>
            </div>
          )}

          {listError && (
            <div
              style={{
                marginBottom: '12px',
                padding: '8px 10px',
                borderRadius: '6px',
                background: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#b91c1c',
                fontSize: '12px',
              }}
            >
              {listError}
            </div>
          )}

          {/* 列表主体 */}
          {listLoading && knowledgeBases.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '32px 12px', color: '#64748b', fontSize: '13px' }}>
              <Loader2 size={20} style={{ margin: '0 auto 8px', animation: 'spin 1s linear infinite' }} />
              正在加载知识库...
            </div>
          ) : knowledgeBases.length === 0 ? (
            <div
              style={{
                textAlign: 'center',
                padding: '28px 12px',
                color: 'var(--color-text-secondary)',
                fontSize: '13px',
              }}
            >
              <FolderOpen size={34} color="#cbd5e1" style={{ margin: '0 auto 10px' }} />
              <div style={{ fontWeight: 500, color: '#475569', marginBottom: '4px' }}>暂无企业知识库</div>
              <div style={{ fontSize: '12px', marginBottom: '14px' }}>
                创建第一个知识库并上传企业资质或历史标书吧
              </div>
              <button
                type="button"
                onClick={() => setShowCreateForm(true)}
                style={{
                  padding: '7px 14px',
                  borderRadius: '6px',
                  border: 'none',
                  background: '#059669',
                  color: 'white',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <Plus size={14} /> 新建知识库
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {knowledgeBases.map((kb) => {
                const isSelected = kb.id === selectedKbId;
                const confirmingDelete = deleteConfirmId === kb.id;
                const isDeleting = deletingId === kb.id;

                return (
                  <div
                    key={kb.id}
                    onClick={() => handleSelectKb(kb.id)}
                    style={{
                      padding: '11px 12px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      border: `1px solid ${isSelected ? '#059669' : 'var(--color-border)'}`,
                      borderLeft: isSelected ? '3px solid #059669' : '1px solid var(--color-border)',
                      background: isSelected ? '#ecfdf5' : 'white',
                      transition: 'all 0.15s ease',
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
                          color: isSelected ? '#065f46' : '#0f172a',
                          wordBreak: 'break-word',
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
                          style={{
                            background: 'none',
                            border: 'none',
                            color: '#94a3b8',
                            cursor: 'pointer',
                            padding: '2px',
                            flexShrink: 0,
                          }}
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
                        marginTop: '6px',
                        fontSize: '11px',
                        color: 'var(--color-text-secondary)',
                      }}
                    >
                      <span
                        style={{
                          padding: '1px 6px',
                          borderRadius: '4px',
                          background: isSelected ? '#d1fae5' : '#f1f5f9',
                          color: isSelected ? '#065f46' : '#475569',
                          fontWeight: 500,
                        }}
                      >
                        {kb.doc_count} 个切片
                      </span>
                      <span>{formatDateTime(kb.created_at)}</span>
                    </div>

                    {confirmingDelete && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        style={{
                          marginTop: '8px',
                          paddingTop: '8px',
                          borderTop: '1px dashed #fca5a5',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '6px',
                        }}
                      >
                        <span style={{ fontSize: '11px', color: '#dc2626', fontWeight: 500 }}>
                          确定删除此库及向量？
                        </span>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            type="button"
                            onClick={() => void handleDeleteKb(kb.id)}
                            disabled={isDeleting}
                            style={{
                              padding: '3px 8px',
                              borderRadius: '4px',
                              border: 'none',
                              background: '#dc2626',
                              color: 'white',
                              fontSize: '11px',
                              cursor: isDeleting ? 'not-allowed' : 'pointer',
                            }}
                          >
                            {isDeleting ? '删除中' : '确认'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteConfirmId('')}
                            disabled={isDeleting}
                            style={{
                              padding: '3px 8px',
                              borderRadius: '4px',
                              border: '1px solid var(--color-border)',
                              background: 'white',
                              color: '#64748b',
                              fontSize: '11px',
                              cursor: 'pointer',
                            }}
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
        </div>

        {/* 右侧主区 */}
        {selectedKb ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
            {/* 当前知识库概览头 */}
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '16px 20px',
                border: '1px solid var(--color-border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '12px',
              }}
            >
              <div>
                <div style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>{selectedKb.name}</span>
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: '#ecfdf5',
                      color: '#047857',
                      fontWeight: 600,
                    }}
                  >
                    共 {selectedKb.doc_count} 个知识切片
                  </span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                  创建时间：{formatDateTime(selectedKb.created_at)}
                  {selectedKb.collection_name ? ` · 向量集合：${selectedKb.collection_name}` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => navigate('/generate')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  padding: '6px 12px',
                  borderRadius: '6px',
                  border: '1px solid #bfdbfe',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                前往投标生成使用
                <ArrowRight size={13} />
              </button>
            </div>

            {/* a) 文档上传入库卡片 */}
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '20px',
                border: '1px solid var(--color-border)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: '12px',
                }}
              >
                <div>
                  <h3 style={{ fontSize: '15px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <Upload size={16} color="#059669" />
                    文档上传与切片入库
                  </h3>
                  <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                    支持单文件或多文件批量上传（.pdf、.docx、.doc、.txt、.md、.html），自动解析分段并写入向量索引
                  </p>
                </div>
                {uploadQueue.length > 0 && !uploading && (
                  <button
                    type="button"
                    onClick={() => setUploadQueue([])}
                    style={{
                      fontSize: '12px',
                      color: '#64748b',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                    }}
                  >
                    清空记录
                  </button>
                )}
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
                  border: `2px dashed ${isDragging ? '#059669' : '#cbd5e1'}`,
                  borderRadius: '10px',
                  padding: '26px 20px',
                  textAlign: 'center',
                  background: isDragging ? '#ecfdf5' : '#f8fafc',
                  cursor: uploading ? 'not-allowed' : 'pointer',
                  transition: 'all 0.15s ease',
                  opacity: uploading ? 0.75 : 1,
                }}
              >
                {uploading ? (
                  <>
                    <Loader2 size={28} color="#059669" style={{ margin: '0 auto 8px', animation: 'spin 1s linear infinite' }} />
                    <div style={{ fontSize: '14px', fontWeight: 600, color: '#065f46' }}>
                      正在解析与向量化入库，请稍候...
                    </div>
                  </>
                ) : (
                  <>
                    <Upload size={28} color={isDragging ? '#059669' : '#64748b'} style={{ margin: '0 auto 8px' }} />
                    <div style={{ fontSize: '14px', fontWeight: 600, color: '#0f172a' }}>
                      点击选择文件，或将文件拖拽至此处
                    </div>
                    <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>
                      支持批量上传 PDF / Word (.docx, .doc) / TXT / Markdown / HTML
                    </div>
                  </>
                )}
              </div>

              {/* 上传进度与结果队列 */}
              {uploadQueue.length > 0 && (
                <div style={{ marginTop: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {uploadQueue.map((item) => (
                    <div
                      key={item.id}
                      style={{
                        padding: '10px 12px',
                        borderRadius: '8px',
                        border: `1px solid ${
                          item.status === 'success'
                            ? '#bbf7d0'
                            : item.status === 'error'
                            ? '#fecaca'
                            : item.status === 'uploading'
                            ? '#bfdbfe'
                            : '#e2e8f0'
                        }`,
                        background:
                          item.status === 'success'
                            ? '#f0fdf4'
                            : item.status === 'error'
                            ? '#fef2f2'
                            : item.status === 'uploading'
                            ? '#eff6ff'
                            : '#f8fafc',
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: '12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: 1, minWidth: 0 }}>
                        {item.status === 'uploading' && (
                          <Loader2
                            size={16}
                            color="#2563eb"
                            style={{ flexShrink: 0, marginTop: '2px', animation: 'spin 1s linear infinite' }}
                          />
                        )}
                        {item.status === 'success' && (
                          <CheckCircle2 size={16} color="#059669" style={{ flexShrink: 0, marginTop: '2px' }} />
                        )}
                        {item.status === 'error' && (
                          <XCircle size={16} color="#dc2626" style={{ flexShrink: 0, marginTop: '2px' }} />
                        )}
                        {item.status === 'pending' && (
                          <FileText size={16} color="#64748b" style={{ flexShrink: 0, marginTop: '2px' }} />
                        )}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: '13px', fontWeight: 500, color: '#0f172a', wordBreak: 'break-all' }}>
                            {item.fileName}{' '}
                            <span style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 400 }}>
                              ({formatFileSize(item.fileSize)})
                            </span>
                          </div>
                          {item.status === 'pending' && (
                            <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>等待解析与入库...</div>
                          )}
                          {item.status === 'uploading' && (
                            <div style={{ fontSize: '12px', color: '#1d4ed8', marginTop: '2px' }}>
                              正在提取文本、智能分块并调用 Embedding 向量化...
                            </div>
                          )}
                          {item.status === 'success' && (
                            <div style={{ fontSize: '12px', color: '#047857', marginTop: '2px' }}>
                              入库成功，新增 <strong>{item.chunksAdded ?? 0}</strong> 个知识切片
                              {item.warnings && item.warnings.length > 0 && (
                                <div style={{ color: '#b45309', marginTop: '2px' }}>
                                  提示：{item.warnings.join('；')}
                                </div>
                              )}
                            </div>
                          )}
                          {item.status === 'error' && (
                            <div style={{ fontSize: '12px', color: '#b91c1c', marginTop: '2px', wordBreak: 'break-word' }}>
                              {item.error}
                              {item.error?.includes('Embedding') && (
                                <button
                                  type="button"
                                  onClick={() => navigate('/settings?tab=llm')}
                                  style={{
                                    marginLeft: '8px',
                                    color: '#1d4ed8',
                                    background: 'none',
                                    border: 'none',
                                    textDecoration: 'underline',
                                    cursor: 'pointer',
                                    fontSize: '12px',
                                    padding: 0,
                                  }}
                                >
                                  立即配置
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* b) 检索召回测试卡片 */}
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '20px',
                border: '1px solid var(--color-border)',
              }}
            >
              <div style={{ marginBottom: '12px' }}>
                <h3 style={{ fontSize: '15px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Search size={16} color="#1a56db" />
                  检索召回测试
                </h3>
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                  输入招投标常用查询词，验证上传文档是否已被成功索引并准确召回
                </p>
              </div>

              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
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
                  style={{
                    flex: 1,
                    minWidth: '220px',
                    padding: '9px 12px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '6px',
                    fontSize: '13px',
                    boxSizing: 'border-box',
                  }}
                />
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '0 10px',
                    height: '38px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    background: '#f8fafc',
                    fontSize: '12px',
                    color: '#475569',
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
                      padding: '3px 6px',
                      border: '1px solid #cbd5e1',
                      borderRadius: '4px',
                      fontSize: '12px',
                      background: 'white',
                      textAlign: 'center',
                    }}
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void handleSearch()}
                  disabled={searching || !searchQuery.trim()}
                  style={{
                    height: '38px',
                    padding: '0 16px',
                    borderRadius: '6px',
                    border: 'none',
                    background: searching || !searchQuery.trim() ? '#94a3b8' : 'var(--color-primary)',
                    color: 'white',
                    fontSize: '13px',
                    fontWeight: 500,
                    cursor: searching || !searchQuery.trim() ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  {searching ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Search size={14} />
                  )}
                  {searching ? '检索中...' : '检索测试'}
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
                <span style={{ fontSize: '11px', color: '#94a3b8' }}>示例查询：</span>
                {QUICK_SEARCH_EXAMPLES.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => {
                      setSearchQuery(example);
                      void handleSearch(example);
                    }}
                    style={{
                      fontSize: '11px',
                      padding: '2px 8px',
                      borderRadius: '999px',
                      border: '1px solid #e2e8f0',
                      background: '#f8fafc',
                      color: '#475569',
                      cursor: 'pointer',
                    }}
                  >
                    {example}
                  </button>
                ))}
              </div>

              {searchError && (
                <div
                  style={{
                    marginTop: '12px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    background: '#fef2f2',
                    border: '1px solid #fecaca',
                    color: '#b91c1c',
                    fontSize: '12px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                  }}
                >
                  <span>{searchError}</span>
                  {searchError.includes('Embedding') && (
                    <button
                      type="button"
                      onClick={() => navigate('/settings?tab=llm')}
                      style={{
                        padding: '4px 10px',
                        borderRadius: '6px',
                        border: 'none',
                        background: '#dc2626',
                        color: 'white',
                        fontSize: '12px',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      }}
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
                      fontSize: '12px',
                      fontWeight: 600,
                      color: '#475569',
                      marginBottom: '10px',
                      display: 'flex',
                      justifyContent: 'space-between',
                    }}
                  >
                    <span>召回结果（共命中 {searchResults.length} 条片段）</span>
                  </div>

                  {searchResults.length === 0 ? (
                    <div
                      style={{
                        padding: '24px',
                        borderRadius: '8px',
                        background: '#f8fafc',
                        border: '1px dashed #cbd5e1',
                        textAlign: 'center',
                        fontSize: '13px',
                        color: '#64748b',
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
                              borderRadius: '8px',
                              border: '1px solid var(--color-border)',
                              background: '#fafbfc',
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
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span
                                  style={{
                                    padding: '1px 7px',
                                    borderRadius: '999px',
                                    background: '#eff6ff',
                                    color: '#1d4ed8',
                                    fontSize: '11px',
                                    fontWeight: 700,
                                  }}
                                >
                                  #{idx + 1}
                                </span>
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                    fontSize: '12px',
                                    fontWeight: 600,
                                    color: '#334155',
                                  }}
                                >
                                  <FileText size={13} color="#059669" />
                                  {source}
                                </span>
                              </div>
                              <span
                                style={{
                                  fontSize: '11px',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  background: '#ecfdf5',
                                  color: '#047857',
                                  fontWeight: 600,
                                }}
                              >
                                相关度: {scoreValue.toFixed(4)}
                              </span>
                            </div>
                            <div
                              style={{
                                fontSize: '13px',
                                lineHeight: 1.7,
                                color: '#1e293b',
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                background: 'white',
                                padding: '10px 12px',
                                borderRadius: '6px',
                                border: '1px solid #f1f5f9',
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
            </div>
          </div>
        ) : (
          <div
            style={{
              background: 'var(--color-surface)',
              borderRadius: '12px',
              padding: '64px 24px',
              border: '1px solid var(--color-border)',
              textAlign: 'center',
              color: 'var(--color-text-secondary)',
            }}
          >
            <BookOpen size={44} color="#cbd5e1" style={{ margin: '0 auto 12px' }} />
            <div style={{ fontSize: '15px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
              请先在左侧选择或新建一个企业知识库
            </div>
            <div style={{ fontSize: '13px', marginBottom: '18px' }}>
              建议按用途分类建立知识库，例如「公司资质与业绩库」「历史优秀标书库」「产品参数手册」
            </div>
            <button
              type="button"
              onClick={() => setShowCreateForm(true)}
              style={{
                padding: '8px 16px',
                borderRadius: '8px',
                border: 'none',
                background: '#059669',
                color: 'white',
                fontSize: '13px',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Plus size={15} />
              立即新建知识库
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
