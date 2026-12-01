import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Archive,
  ArrowDownUp,
  ArrowRight,
  ArrowRightLeft,
  BookOpen,
  Building2,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  FolderKanban,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserX,
  X,
} from 'lucide-react';
import {
  adminApi,
  generateApi,
  getApiErrorMessage,
  type AdminMemberItem,
  type AdminProjectDetailResponse,
  type AdminProjectItem,
  type AdminProjectListSummary,
} from '../../services/api';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';
import { ADMIN_PERMISSIONS, hasPermission } from '../../utils/permissions';
import { getProjectWorkflowState } from '../../utils/workflow';
import AdminDrawer from './AdminDrawer';
import AdminModal from './AdminModal';
import { HorizontalShareBars } from './AdminCharts';
import {
  countInProgressProjects,
  formatCompactNumber,
  formatCost,
  formatDateTime,
  formatDeadlineCountdown,
  formatExactNumber,
  formatRelativeTime,
  formatWords,
  getChapterStatusMeta,
  getProjectStatusMeta,
  getRiskLevelMeta,
  getSceneLabel,
} from './adminFormatters';

interface ProjectsTabProps {
  initialProjectId?: string;
  onConsumedInitialAction?: () => void;
}

const STATUS_FILTER_OPTIONS = [
  { value: '', label: '全部阶段' },
  { value: 'created', label: '已立项' },
  { value: 'interpreting', label: '解读中' },
  { value: 'analyzing', label: '分析中' },
  { value: 'interpreted', label: '已解读' },
  { value: 'outlining', label: '大纲编排' },
  { value: 'generating', label: '生成中' },
  { value: 'generated', label: '已生成' },
  { value: 'checking', label: '审查中' },
  { value: 'formatting', label: '排版中' },
  { value: 'completed', label: '已完成' },
  { value: 'archived', label: '已归档' },
];

const RISK_FILTER_OPTIONS = [
  { value: '', label: '全部合规风险' },
  { value: 'high', label: '高风险' },
  { value: 'medium', label: '中风险' },
  { value: 'low', label: '低风险' },
  { value: 'none', label: '未审查' },
];

const SORT_OPTIONS: Array<{ value: 'updated_at' | 'created_at' | 'words' | 'tokens' | 'name'; label: string }> = [
  { value: 'updated_at', label: '最近更新' },
  { value: 'created_at', label: '创建时间' },
  { value: 'words', label: '产出字数' },
  { value: 'tokens', label: 'Token 消耗' },
  { value: 'name', label: '项目名称' },
];

export default function ProjectsTab({
  initialProjectId,
  onConsumedInitialAction,
}: ProjectsTabProps) {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);
  const upsertProject = useAppStore((s) => s.upsertProject);
  const removeProject = useAppStore((s) => s.removeProject);
  const setCurrentProject = useAppStore((s) => s.setCurrentProject);

  const canManage = hasPermission(user, ADMIN_PERMISSIONS.PROJECTS_MANAGE, authRequired);
  const canReadMembers = hasPermission(user, ADMIN_PERMISSIONS.MEMBERS_READ, authRequired);

  const [items, setItems] = useState<AdminProjectItem[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<AdminProjectListSummary>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Filters
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [riskFilter, setRiskFilter] = useState('');
  const [sortBy, setSortBy] = useState<'updated_at' | 'created_at' | 'words' | 'tokens' | 'name'>('updated_at');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  // Members list for filter & owner transfer
  const [members, setMembers] = useState<AdminMemberItem[]>([]);

  // Right slide-over Project Insight Drawer
  const [detailProjectId, setDetailProjectId] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<AdminProjectDetailResponse | null>(null);
  const [detailError, setDetailError] = useState('');

  // Chapter read-only inline preview inside drawer
  const [expandedChapterId, setExpandedChapterId] = useState<string | null>(null);
  const [chapterCache, setChapterCache] = useState<Record<string, { content: string; word_count?: number }>>({});
  const [chapterLoadingId, setChapterLoadingId] = useState<string | null>(null);
  const [chapterErrorMap, setChapterErrorMap] = useState<Record<string, string>>({});

  // Transfer owner modal (opened from drawer footer)
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [transferNewOwnerId, setTransferNewOwnerId] = useState('');
  const [transferReason, setTransferReason] = useState('');
  const [transferBusy, setTransferBusy] = useState(false);

  // Archive / restore busy
  const [archivingBusy, setArchivingBusy] = useState(false);

  // Safe delete modal (opened from drawer footer)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
      setPage(1);
    }, 260);
    return () => window.clearTimeout(t);
  }, [query]);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await adminApi.listProjects({
        q: debouncedQuery || undefined,
        owner_id: ownerId || undefined,
        status: statusFilter || undefined,
        risk_level: riskFilter || undefined,
        sort: sortBy,
        order: sortOrder,
        page,
        page_size: pageSize,
      });
      setItems(res.data.items || []);
      setTotal(res.data.total || 0);
      setSummary(res.data.summary || {});
    } catch (e) {
      setError(getApiErrorMessage(e, '加载全部项目失败'));
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, ownerId, statusFilter, riskFilter, sortBy, sortOrder, page]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    if (!canReadMembers) return;
    adminApi
      .listMembers({ page: 1, page_size: 100 })
      .then((res) => setMembers(res.data.items || []))
      .catch(() => undefined);
  }, [canReadMembers]);

  const openProjectDrawer = useCallback(async (projectId: string) => {
    setDetailProjectId(projectId);
    setDetailData(null);
    setDetailError('');
    setDetailLoading(true);
    setExpandedChapterId(null);
    setChapterCache({});
    setChapterErrorMap({});
    try {
      const res = await adminApi.getProjectDetail(projectId);
      setDetailData(res.data);
    } catch (e) {
      setDetailError(getApiErrorMessage(e, '加载项目透视详情失败'));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialProjectId) {
      void openProjectDrawer(initialProjectId);
      onConsumedInitialAction?.();
    }
  }, [initialProjectId, openProjectDrawer, onConsumedInitialAction]);

  const ownerOptions = useMemo(() => {
    const map = new Map<string, { id: string; name: string; email: string; is_active: boolean }>();
    for (const m of members) {
      map.set(m.user_id, { id: m.user_id, name: m.name, email: m.email, is_active: m.is_active });
    }
    for (const p of items) {
      if (p.owner?.id && !map.has(p.owner.id)) {
        map.set(p.owner.id, {
          id: p.owner.id,
          name: p.owner.name,
          email: p.owner.email,
          is_active: p.owner.is_active,
        });
      }
    }
    return Array.from(map.values());
  }, [members, items]);

  const activeOwnerOptions = useMemo(() => ownerOptions.filter((o) => o.is_active), [ownerOptions]);

  const handleEnterProjectReview = (project: {
    id: string;
    name: string;
    status: string;
    created_at?: string | null;
    owner?: { id?: string; name?: string; email?: string } | null;
    workflow?: AdminProjectItem['workflow'];
  }) => {
    const normalized = {
      id: project.id,
      name: project.name,
      status: project.status,
      created_at: project.created_at || new Date().toISOString(),
      user_id: project.owner?.id || null,
      owner_name: project.owner?.name || undefined,
      owner_email: project.owner?.email || undefined,
      workflow: project.workflow,
    };
    upsertProject(normalized);
    setCurrentProject(project.id);
    const wf = getProjectWorkflowState(normalized);
    navigate(wf.recommendedPath || '/interpret');
  };

  const handleToggleChapterPreview = async (projectId: string, chapterId: string) => {
    if (expandedChapterId === chapterId) {
      setExpandedChapterId(null);
      return;
    }
    setExpandedChapterId(chapterId);
    if (chapterCache[chapterId]) return;

    setChapterLoadingId(chapterId);
    setChapterErrorMap((prev) => ({ ...prev, [chapterId]: '' }));
    try {
      const res = await generateApi.getChapterContent(projectId, chapterId);
      const content = res.data?.chapter?.content ?? '';
      const wordCount = res.data?.chapter?.word_count;
      setChapterCache((prev) => ({
        ...prev,
        [chapterId]: { content, word_count: wordCount },
      }));
    } catch (e) {
      setChapterErrorMap((prev) => ({
        ...prev,
        [chapterId]: getApiErrorMessage(e, '读取章节正文失败'),
      }));
    } finally {
      setChapterLoadingId(null);
    }
  };

  const handleConfirmTransfer = async () => {
    if (!detailData || !transferNewOwnerId || transferBusy) return;
    setTransferBusy(true);
    setFeedback(null);
    try {
      await adminApi.transferProject(detailData.id, {
        new_owner_id: transferNewOwnerId,
        reason: transferReason.trim() || undefined,
      });
      const targetUser = ownerOptions.find((o) => o.id === transferNewOwnerId);
      setFeedback({
        type: 'success',
        text: `项目「${detailData.name}」负责人已变更为 ${targetUser?.name || transferNewOwnerId}`,
      });
      setTransferModalOpen(false);
      setTransferNewOwnerId('');
      setTransferReason('');
      void loadProjects();
      void openProjectDrawer(detailData.id);
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '变更负责人失败') });
    } finally {
      setTransferBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!detailData || archivingBusy) return;
    setArchivingBusy(true);
    setFeedback(null);
    try {
      if (detailData.status === 'archived') {
        await adminApi.restoreProject(detailData.id);
        setFeedback({ type: 'success', text: `项目「${detailData.name}」已恢复` });
      } else {
        await adminApi.archiveProject(detailData.id);
        setFeedback({ type: 'success', text: `项目「${detailData.name}」已归档` });
      }
      void loadProjects();
      void openProjectDrawer(detailData.id);
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '更新项目归档状态失败') });
    } finally {
      setArchivingBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!detailData || deleteConfirmInput.trim() !== detailData.name || deleteBusy) return;
    setDeleteBusy(true);
    setFeedback(null);
    try {
      const deletedId = detailData.id;
      await adminApi.deleteProject(deletedId, detailData.name);
      removeProject(deletedId);
      setFeedback({ type: 'success', text: `项目「${detailData.name}」已删除` });
      setDeleteModalOpen(false);
      setDeleteConfirmInput('');
      setDetailProjectId(null);
      setDetailData(null);
      void loadProjects();
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '删除项目失败') });
    } finally {
      setDeleteBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const detailCheck = detailData?.latest_check ?? detailData?.check ?? null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`bm-callout ${feedback.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
          style={{ alignItems: 'center', justifyContent: 'space-between' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {feedback.type === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            style={{ width: '24px', height: '24px' }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Main Clean Single-Table Card */}
      <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        {/* Compact Summary Header */}
        <div className="bm-toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0, fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
            <span>
              共 <strong style={{ color: 'var(--color-text)' }}>{formatExactNumber(total)}</strong> 个项目
            </span>
            <span>·</span>
            <span>
              进行中 <strong style={{ color: 'var(--color-text)' }}>{formatExactNumber(summary.projects_in_progress ?? countInProgressProjects(summary.by_status))}</strong>
            </span>
            <span>·</span>
            <span>
              累计 <strong style={{ color: 'var(--color-text)' }}>{formatWords(summary.words_total)}</strong>
            </span>
            <span>·</span>
            <span>
              消耗 <strong style={{ color: 'var(--color-text)' }}>{formatCompactNumber(summary.tokens_total)}</strong> Token
              {summary.cost_total != null && (
                <strong style={{ color: '#0f766e', marginLeft: '6px' }}>{formatCost(summary.cost_total)}</strong>
              )}
            </span>
          </div>

          <button
            type="button"
            onClick={() => void loadProjects()}
            disabled={loading}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <RefreshCw size={13} style={loading ? { animation: 'spin 1s linear infinite' } : undefined} />
            <span>刷新</span>
          </button>
        </div>

        {/* Filter Bar */}
        <div className="bm-filter-bar">
          <div className="bm-search-box" style={{ width: '220px' }}>
            <span className="bm-search-icon">
              <Search size={14} />
            </span>
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索项目名称..."
              className="bm-input bm-input-sm"
            />
          </div>

          <select
            value={ownerId}
            onChange={(e) => {
              setOwnerId(e.target.value);
              setPage(1);
            }}
            className="bm-select bm-select-sm"
            style={{ width: '150px' }}
            aria-label="按负责人筛选"
          >
            <option value="">全部负责人</option>
            {ownerOptions.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
                {!o.is_active ? '（已停用）' : ''}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="bm-select bm-select-sm"
            style={{ width: '124px' }}
            aria-label="按阶段状态筛选"
          >
            {STATUS_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            value={riskFilter}
            onChange={(e) => {
              setRiskFilter(e.target.value);
              setPage(1);
            }}
            className="bm-select bm-select-sm"
            style={{ width: '132px' }}
            aria-label="按合规风险等级筛选"
          >
            {RISK_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.target.value as typeof sortBy);
              setPage(1);
            }}
            className="bm-select bm-select-sm"
            style={{ width: '122px' }}
            aria-label="排序维度"
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                按{opt.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'))}
            className="bm-btn bm-btn-secondary bm-btn-sm"
            title={sortOrder === 'desc' ? '当前降序，点击切换升序' : '当前升序，点击切换降序'}
          >
            <ArrowDownUp size={13} />
            <span>{sortOrder === 'desc' ? '降序' : '升序'}</span>
          </button>
        </div>

        {error && (
          <div className="bm-callout bm-callout-danger">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}

        {/* Projects Single Table */}
        <div className="bm-table-wrap">
          <table className="bm-table">
            <thead>
              <tr>
                <th style={{ minWidth: '210px' }}>项目名称与阶段</th>
                <th style={{ minWidth: '200px' }}>招标摘要</th>
                <th style={{ minWidth: '115px' }}>负责人</th>
                <th style={{ textAlign: 'right' }}>编写进度</th>
                <th style={{ minWidth: '130px' }}>合规风险</th>
                <th style={{ textAlign: 'right' }}>Token / 参考费用</th>
                <th>最近更新</th>
                <th style={{ textAlign: 'right', minWidth: '138px' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: '48px 16px' }}>
                    <Loader2 size={20} color="var(--color-primary)" className="animate-spin" style={{ margin: '0 auto 8px' }} />
                    <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>正在加载全部项目...</div>
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ textAlign: 'center', padding: '48px 16px', color: 'var(--color-text-secondary)' }}>
                    <FolderKanban size={28} color="var(--color-border-strong)" style={{ margin: '0 auto 8px' }} />
                    <div>当前筛选条件下暂无标书项目</div>
                  </td>
                </tr>
              ) : (
                items.map((p) => {
                  const st = getProjectStatusMeta(p.status);
                  const riskMeta = getRiskLevelMeta(p.check?.risk_level);
                  const countdown = formatDeadlineCountdown(p.tender?.days_left);
                  const hasTenderInfo = Boolean(
                    p.tender?.procurement_unit || p.tender?.budget_display || p.tender?.bid_deadline,
                  );

                  return (
                    <tr
                      key={p.id}
                      onClick={() => void openProjectDrawer(p.id)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>{p.name}</span>
                            <span className={`bm-badge bm-badge-${st.tone}`} style={{ height: '19px', fontSize: '11px' }}>
                              <span style={{ width: '5px', height: '5px', borderRadius: '50%', background: st.dot }} />
                              {st.label}
                            </span>
                          </div>
                          {p.tender?.project_code && (
                            <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', fontFamily: 'var(--font-mono)' }}>
                              {p.tender.project_code}
                            </span>
                          )}
                        </div>
                      </td>

                      <td>
                        {hasTenderInfo ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '12px' }}>
                            {p.tender?.procurement_unit && (
                              <div
                                style={{
                                  color: 'var(--color-text-body)',
                                  maxWidth: '220px',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={p.tender.procurement_unit}
                              >
                                {p.tender.procurement_unit}
                              </div>
                            )}
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', color: 'var(--color-text-secondary)' }}>
                              {p.tender?.budget_display && (
                                <span style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                                  {p.tender.budget_display}
                                </span>
                              )}
                              {countdown && (
                                <span className={`bm-badge bm-badge-${countdown.tone}`} style={{ height: '18px', fontSize: '10.5px', padding: '0 6px' }}>
                                  {countdown.label}
                                </span>
                              )}
                              {!countdown && p.tender?.bid_deadline_date && (
                                <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                                  截标 {p.tender.bid_deadline_date}
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>未提取招标摘要</span>
                        )}
                      </td>

                      <td className="whitespace-nowrap" style={{ whiteSpace: 'nowrap' }}>
                        {p.owner ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                            <span style={{ fontWeight: 500, color: 'var(--color-text)' }}>{p.owner.name}</span>
                            {!p.owner.is_active && (
                              <span className="bm-badge bm-badge-danger" style={{ height: '18px', fontSize: '10.5px', padding: '0 5px' }}>
                                <UserX size={10} /> 停用
                              </span>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: 'var(--color-text-muted)', fontSize: '12px' }}>未指定</span>
                        )}
                      </td>

                      <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                        <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                          {p.chapters_generated} / {p.chapters_total} 章
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)' }}>
                          {formatWords(p.words_total)}
                        </div>
                      </td>

                      <td>
                        {p.check ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', alignItems: 'flex-start' }}>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                              <span className={`bm-badge bm-badge-${riskMeta.tone}`} style={{ height: '19px', fontSize: '11px' }}>
                                {riskMeta.label}
                              </span>
                              {typeof p.check.composite_score === 'number' && (
                                <span style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                                  {Math.round(p.check.composite_score)} 分
                                </span>
                              )}
                            </div>
                            {(p.check.veto || (p.check.veto_count ?? 0) > 0) && (
                              <span style={{ fontSize: '11px', color: 'var(--color-danger)', fontWeight: 500 }}>
                                含 {Math.max(1, p.check.veto_count ?? 0)} 项否决风险
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="bm-badge bm-badge-neutral" style={{ height: '19px', fontSize: '11px' }}>
                            未审查
                          </span>
                        )}
                      </td>

                      <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                        <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                          {formatCompactNumber(p.tokens_total)}
                        </div>
                        <div style={{ fontSize: '11.5px', color: p.cost != null ? '#0f766e' : 'var(--color-text-muted)' }}>
                          {formatCost(p.cost, '—')}
                        </div>
                      </td>

                      <td className="whitespace-nowrap" style={{ fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                        <span title={formatDateTime(p.updated_at || p.last_usage_at)}>
                          {formatRelativeTime(p.updated_at || p.last_usage_at)}
                        </span>
                      </td>

                      <td
                        style={{ textAlign: 'right', whiteSpace: 'nowrap' }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => handleEnterProjectReview(p)}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                            style={{ height: '26px', padding: '0 9px' }}
                          >
                            <span>进入审阅</span>
                            <ArrowRight size={11} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void openProjectDrawer(p.id)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: '26px', padding: '0 9px' }}
                          >
                            <Eye size={12} />
                            <span>详情</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: '12px',
            color: 'var(--color-text-secondary)',
          }}
        >
          <span>
            共 {formatExactNumber(total)} 个项目 · 第 {page} / {totalPages} 页
          </span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              上一页
            </button>
            <button
              type="button"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              下一页
            </button>
          </div>
        </div>
      </section>

      {/* ==================== RIGHT SLIDE-OVER: PROJECT INSIGHT DRAWER ==================== */}
      <AdminDrawer
        open={Boolean(detailProjectId)}
        title={detailData?.name || '项目透视详情'}
        subtitle={
          detailData
            ? `负责人：${detailData.owner?.name || '未指定'} · 阶段：${getProjectStatusMeta(detailData.status).label} · 更新于 ${formatRelativeTime(detailData.updated_at)}`
            : '正在加载项目透视详情...'
        }
        width="720px"
        onClose={() => setDetailProjectId(null)}
        headerExtra={
          detailData ? (
            <button
              type="button"
              onClick={() => handleEnterProjectReview(detailData)}
              className="bm-btn bm-btn-soft bm-btn-sm"
            >
              <span>进入审阅</span>
              <ArrowRight size={12} />
            </button>
          ) : undefined
        }
        footer={
          detailData ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {canManage && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setTransferNewOwnerId('');
                        setTransferReason('');
                        setTransferModalOpen(true);
                      }}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      <ArrowRightLeft size={13} />
                      <span>变更负责人</span>
                    </button>
                    <button
                      type="button"
                      disabled={archivingBusy}
                      onClick={() => void handleToggleArchive()}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      {detailData.status === 'archived' ? <RotateCcw size={13} /> : <Archive size={13} />}
                      <span>{detailData.status === 'archived' ? '恢复项目' : '归档'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDeleteConfirmInput('');
                        setDeleteModalOpen(true);
                      }}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                    >
                      <Trash2 size={13} />
                      <span>删除项目</span>
                    </button>
                  </>
                )}
              </div>
              <button type="button" onClick={() => setDetailProjectId(null)} className="bm-btn bm-btn-secondary bm-btn-sm">
                关闭
              </button>
            </>
          ) : undefined
        }
      >
        {detailLoading ? (
          <div className="bm-empty" style={{ padding: '64px 16px' }}>
            <Loader2 size={22} color="var(--color-primary)" className="animate-spin" />
          </div>
        ) : detailError ? (
          <div className="bm-callout bm-callout-danger">{detailError}</div>
        ) : detailData ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
            {/* Top 3 Compact Metrics */}
            <div className="bm-kpi-grid bm-kpi-grid-3">
              <div className="bm-kpi-card bm-kpi-accent-primary">
                <div className="bm-kpi-label">标书编写进度</div>
                <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
                  {formatWords(detailData.words_total)}
                </div>
                <div className="bm-kpi-meta">
                  已生成 {detailData.chapters_generated ?? 0} / {detailData.chapters_total ?? 0} 章
                </div>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-warning">
                <div className="bm-kpi-label">累计 Token 与参考费用</div>
                <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
                  {formatCompactNumber(detailData.tokens_total)}
                </div>
                <div className="bm-kpi-meta">
                  {detailData.cost != null ? `参考费用 ${formatCost(detailData.cost)}` : '未配置单价'} ·{' '}
                  {formatExactNumber(detailData.llm_calls)} 次调用
                </div>
              </div>
              <div
                className={`bm-kpi-card ${
                  detailCheck?.risk_level === 'high'
                    ? 'bm-kpi-accent-danger'
                    : detailCheck?.risk_level === 'medium'
                      ? 'bm-kpi-accent-warning'
                      : detailCheck?.risk_level === 'low'
                        ? 'bm-kpi-accent-success'
                        : 'bm-kpi-accent-neutral'
                }`}
              >
                <div className="bm-kpi-label">合规风险评估</div>
                <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
                  {detailCheck ? getRiskLevelMeta(detailCheck.risk_level).label : '未审查'}
                </div>
                <div className="bm-kpi-meta">
                  {detailCheck && typeof detailCheck.composite_score === 'number'
                    ? `风险分 ${Math.round(detailCheck.composite_score)} / 100`
                    : '尚未执行合规风险评估'}
                </div>
              </div>
            </div>

            {/* 1. Tender Key Info Card */}
            <section
              style={{
                padding: '14px 16px',
                borderRadius: '10px',
                border: '1px solid var(--color-border)',
                background: 'var(--color-surface-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <h4 className="bm-section-title" style={{ fontSize: '13.5px' }}>
                  <Building2 size={14} color="var(--color-primary)" />
                  <span>招标关键信息</span>
                </h4>
                {(() => {
                  const cd = formatDeadlineCountdown(detailData.tender?.days_left);
                  return cd ? <span className={`bm-badge bm-badge-${cd.tone}`}>{cd.label}</span> : null;
                })()}
              </div>

              {detailData.tender &&
              (detailData.tender.procurement_unit ||
                detailData.tender.project_code ||
                detailData.tender.budget_display ||
                detailData.tender.bid_deadline ||
                detailData.tender.project_overview) ? (
                <>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                      gap: '8px 16px',
                      fontSize: '12.5px',
                    }}
                  >
                    <div>
                      <span style={{ color: 'var(--color-text-muted)' }}>采购单位：</span>
                      <span style={{ color: 'var(--color-text)', fontWeight: 500 }}>
                        {detailData.tender.procurement_unit || '—'}
                      </span>
                    </div>
                    <div>
                      <span style={{ color: 'var(--color-text-muted)' }}>项目编号：</span>
                      <span style={{ color: 'var(--color-text)', fontFamily: 'var(--font-mono)' }}>
                        {detailData.tender.project_code || '—'}
                      </span>
                    </div>
                    <div>
                      <span style={{ color: 'var(--color-text-muted)' }}>预算 / 限价：</span>
                      <span style={{ color: 'var(--color-text)', fontWeight: 500 }}>
                        {detailData.tender.budget_display ||
                          (detailData.tender.max_price_yuan != null
                            ? `¥${formatExactNumber(detailData.tender.max_price_yuan)}`
                            : '—')}
                      </span>
                    </div>
                    <div>
                      <span style={{ color: 'var(--color-text-muted)' }}>采购方式：</span>
                      <span style={{ color: 'var(--color-text)' }}>
                        {detailData.tender.procurement_method || '—'}
                      </span>
                    </div>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <span style={{ color: 'var(--color-text-muted)' }}>截标时间：</span>
                      <span style={{ color: 'var(--color-text)', fontWeight: 500 }}>
                        <CalendarClock size={12} style={{ display: 'inline', verticalAlign: '-2px', marginRight: '4px' }} />
                        {detailData.tender.bid_deadline || detailData.tender.bid_deadline_date || '—'}
                      </span>
                    </div>
                  </div>
                  {detailData.tender.project_overview && (
                    <div
                      style={{
                        fontSize: '12.5px',
                        lineHeight: 1.6,
                        color: 'var(--color-text-body)',
                        paddingTop: '8px',
                        borderTop: '1px solid var(--color-border)',
                      }}
                    >
                      {detailData.tender.project_overview}
                    </div>
                  )}
                </>
              ) : (
                <div style={{ fontSize: '12.5px', color: 'var(--color-text-muted)' }}>
                  该项目尚未完成招标解读或未提取到结构化招标摘要。
                </div>
              )}
            </section>

            {/* 2. Chapters Progress & Inline Read-Only Preview */}
            <section style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <h4 className="bm-section-title" style={{ fontSize: '13.5px' }}>
                  <BookOpen size={14} color="#059669" />
                  <span>章节进度与正文只读预览</span>
                  <span className="bm-tab-count">{(detailData.chapters || []).length}</span>
                </h4>
                <span className="bm-section-meta">点击已编写章节即可在线展开预览</span>
              </div>

              {(detailData.chapters || []).length === 0 ? (
                <div
                  style={{
                    padding: '16px',
                    borderRadius: '8px',
                    border: '1px dashed var(--color-border)',
                    fontSize: '12.5px',
                    color: 'var(--color-text-muted)',
                    textAlign: 'center',
                  }}
                >
                  该项目尚未生成标书大纲章节
                </div>
              ) : (
                <div
                  style={{
                    border: '1px solid var(--color-border)',
                    borderRadius: '10px',
                    overflow: 'hidden',
                  }}
                >
                  {(detailData.chapters || []).map((ch, idx) => {
                    const chMeta = getChapterStatusMeta(ch.status);
                    const isExpanded = expandedChapterId === ch.id;
                    const canPreview = ch.word_count > 0 || ch.status === 'done' || ch.status === 'completed' || ch.status === 'partial';
                    const isLoadingCh = chapterLoadingId === ch.id;
                    const cached = chapterCache[ch.id];
                    const chErr = chapterErrorMap[ch.id];

                    return (
                      <div
                        key={ch.id}
                        style={{
                          borderBottom:
                            idx < (detailData.chapters || []).length - 1 ? '1px solid var(--color-border)' : 'none',
                        }}
                      >
                        <div
                          onClick={
                            canPreview
                              ? () => void handleToggleChapterPreview(detailData.id, ch.id)
                              : undefined
                          }
                          style={{
                            padding: '9px 12px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '10px',
                            cursor: canPreview ? 'pointer' : 'default',
                            background: isExpanded ? 'var(--color-primary-light)' : 'var(--color-surface)',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0, flex: 1 }}>
                            <span style={{ color: 'var(--color-text-muted)', flexShrink: 0, display: 'inline-flex' }}>
                              {canPreview ? (
                                isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />
                              ) : (
                                <FileText size={13} />
                              )}
                            </span>
                            <span
                              style={{
                                fontSize: '13px',
                                fontWeight: 500,
                                color: 'var(--color-text)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                              title={ch.title}
                            >
                              {ch.title}
                            </span>
                          </div>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                            <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                              {formatWords(ch.word_count)}
                            </span>
                            <span className={`bm-badge bm-badge-${chMeta.tone}`} style={{ height: '19px', fontSize: '11px' }}>
                              {chMeta.label}
                            </span>
                          </div>
                        </div>

                        {isExpanded && (
                          <div
                            style={{
                              padding: '12px 14px',
                              background: 'var(--color-surface-subtle)',
                              borderTop: '1px solid var(--color-border)',
                            }}
                          >
                            {isLoadingCh ? (
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                <Loader2 size={13} className="animate-spin" />
                                <span>正在读取章节正文...</span>
                              </div>
                            ) : chErr ? (
                              <div style={{ fontSize: '12px', color: 'var(--color-danger)' }}>{chErr}</div>
                            ) : cached?.content ? (
                              <div
                                style={{
                                  maxHeight: '280px',
                                  overflowY: 'auto',
                                  padding: '10px 12px',
                                  borderRadius: '7px',
                                  border: '1px solid var(--color-border)',
                                  background: 'var(--color-surface)',
                                  fontSize: '12.5px',
                                  lineHeight: 1.7,
                                  color: 'var(--color-text-body)',
                                  whiteSpace: 'pre-wrap',
                                  wordBreak: 'break-word',
                                }}
                              >
                                {cached.content}
                              </div>
                            ) : (
                              <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>该章节暂无正文内容</div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3. Latest Compliance Risk Summary */}
            <section
              style={{
                padding: '14px 16px',
                borderRadius: '10px',
                border: '1px solid var(--color-border)',
                background: 'var(--color-surface-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <h4 className="bm-section-title" style={{ fontSize: '13.5px' }}>
                  {detailCheck?.risk_level === 'high' || detailCheck?.veto ? (
                    <ShieldAlert size={14} color="var(--color-danger)" />
                  ) : (
                    <ShieldCheck size={14} color="#059669" />
                  )}
                  <span>最新合规风险评估</span>
                </h4>
                {detailCheck?.checked_at && (
                  <span className="bm-section-meta">{formatDateTime(detailCheck.checked_at, true)}</span>
                )}
              </div>

              {detailCheck ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px' }}>
                    <span className={`bm-badge bm-badge-${getRiskLevelMeta(detailCheck.risk_level).tone}`}>
                      {getRiskLevelMeta(detailCheck.risk_level).label}
                    </span>
                    {typeof detailCheck.composite_score === 'number' && (
                      <span>
                        综合风险分：<strong>{Math.round(detailCheck.composite_score)}</strong> / 100（越高风险越大）
                      </span>
                    )}
                    {typeof detailCheck.coverage === 'number' && (
                      <span style={{ color: 'var(--color-text-secondary)' }}>
                        条款覆盖率：{Math.round(detailCheck.coverage * (detailCheck.coverage <= 1 ? 100 : 1))}%
                      </span>
                    )}
                    {detailCheck.coverage && typeof detailCheck.coverage === 'object' && (
                      <span style={{ color: 'var(--color-text-secondary)' }}>
                        已评估维度：{detailCheck.coverage.assessed ?? 0} / {detailCheck.coverage.total ?? 0}
                        {(detailCheck.coverage.missing_dimensions || []).length > 0
                          ? `（未覆盖：${detailCheck.coverage.missing_dimensions!.slice(0, 3).join('、')}）`
                          : ''}
                      </span>
                    )}
                  </div>
                  {(detailCheck.veto_reasons || []).length > 0 && (
                    <div
                      style={{
                        marginTop: '4px',
                        padding: '9px 12px',
                        borderRadius: '8px',
                        background: 'var(--color-danger-light)',
                        border: '1px solid var(--color-danger-border)',
                      }}
                    >
                      <div style={{ fontSize: '12px', fontWeight: 600, color: '#991b1b', marginBottom: '4px' }}>
                        一票否决 / 重大废标风险项：
                      </div>
                      <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '12px', color: '#991b1b', lineHeight: 1.6 }}>
                        {(detailCheck.veto_reasons || []).map((reason, i) => (
                          <li key={i}>{reason}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              ) : (
                <div style={{ fontSize: '12.5px', color: 'var(--color-text-muted)' }}>
                  尚未执行合规风险评估。进入项目审阅后可在「合规审查」模块生成评估报告。
                </div>
              )}
            </section>

            {/* 4. Usage By Scene Breakdown */}
            <section style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <h4 className="bm-section-title" style={{ fontSize: '13.5px' }}>
                按业务环节 Token 与参考费用拆解
              </h4>
              <HorizontalShareBars
                emptyText="该项目暂无分环节用量记录"
                items={(detailData.usage_by_scene || []).map((s) => {
                  const tok = s.total_tokens ?? s.tokens ?? 0;
                  return {
                    key: s.scene,
                    label: s.label || getSceneLabel(s.scene),
                    sublabel: `${formatExactNumber(s.calls)} 次`,
                    value: tok,
                    displayValue: `${formatCompactNumber(tok)} Token`,
                    secondaryValue: s.cost != null ? formatCost(s.cost) : undefined,
                  };
                })}
              />
            </section>
          </div>
        ) : null}
      </AdminDrawer>

      {/* Change Owner Modal */}
      <AdminModal
        open={transferModalOpen}
        title="变更项目负责人"
        subtitle={detailData ? `项目：${detailData.name}` : undefined}
        width="460px"
        onClose={() => setTransferModalOpen(false)}
        footer={
          <>
            <button type="button" onClick={() => setTransferModalOpen(false)} className="bm-btn bm-btn-secondary">
              取消
            </button>
            <button
              type="button"
              disabled={!transferNewOwnerId || transferBusy}
              onClick={() => void handleConfirmTransfer()}
              className="bm-btn bm-btn-primary"
            >
              {transferBusy ? '变更中...' : '确认变更'}
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="bm-callout bm-callout-info" style={{ fontSize: '12.5px' }}>
            <div className="flex-1 leading-relaxed">
              当前负责人：<strong>{detailData?.owner?.name || '未指定'}</strong>
              {detailData?.owner?.email ? `（${detailData.owner.email}）` : ''}。变更后新负责人将接管该项目的读写权限。
            </div>
          </div>

          <div>
            <label className="bm-label">选择新负责人（仅启用账号）</label>
            <select
              value={transferNewOwnerId}
              onChange={(e) => setTransferNewOwnerId(e.target.value)}
              className="bm-select"
            >
              <option value="">请选择接收成员...</option>
              {activeOwnerOptions
                .filter((o) => o.id !== detailData?.owner?.id)
                .map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name} ({o.email})
                  </option>
                ))}
            </select>
          </div>

          <div>
            <label className="bm-label">变更说明（选填，记入操作日志）</label>
            <input
              type="text"
              value={transferReason}
              onChange={(e) => setTransferReason(e.target.value)}
              placeholder="如：项目协作分工调整"
              className="bm-input"
            />
          </div>
        </div>
      </AdminModal>

      {/* Safe Delete Confirmation Modal */}
      <AdminModal
        open={deleteModalOpen}
        title="删除标书项目（不可恢复）"
        subtitle="将同时取消运行中任务并清除关联章节、分析结果与文档文件"
        width="480px"
        onClose={() => setDeleteModalOpen(false)}
        footer={
          <>
            <button type="button" onClick={() => setDeleteModalOpen(false)} className="bm-btn bm-btn-secondary">
              取消
            </button>
            <button
              type="button"
              disabled={!detailData || deleteConfirmInput.trim() !== detailData.name || deleteBusy}
              onClick={() => void handleConfirmDelete()}
              className="bm-btn"
              style={{
                background: 'var(--color-danger)',
                color: '#ffffff',
                borderColor: 'var(--color-danger)',
              }}
            >
              {deleteBusy ? '删除中...' : '确认删除'}
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="bm-callout bm-callout-danger" style={{ fontSize: '12.5px' }}>
            <div className="flex-1 leading-relaxed">
              即将永久删除项目 <strong>「{detailData?.name}」</strong>（负责人 {detailData?.owner?.name || '未知'}，共 {detailData?.chapters_total ?? 0} 章 / {formatWords(detailData?.words_total)}）。此操作不可撤销并记入操作日志。
            </div>
          </div>
          <div>
            <label className="bm-label">
              请输入完整项目名称 <code style={{ color: 'var(--color-danger)' }}>{detailData?.name}</code> 以确认：
            </label>
            <input
              type="text"
              value={deleteConfirmInput}
              onChange={(e) => setDeleteConfirmInput(e.target.value)}
              placeholder={detailData?.name || ''}
              className="bm-input"
              autoFocus
            />
          </div>
        </div>
      </AdminModal>
    </div>
  );
}
