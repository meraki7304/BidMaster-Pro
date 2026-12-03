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
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  FolderKanban,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserX,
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
import AdminFeedbackCallout, { type AdminFeedback } from './AdminFeedbackCallout';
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
import KpiCard from '@/components/common/KpiCard';
import PaginationBar from '@/components/common/PaginationBar';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge, BadgeDot } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty } from '@/components/ui/empty';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Item, ItemActions, ItemButton, ItemGroup } from '@/components/ui/item';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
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
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetHeaderActions,
  SheetNotice,
  SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TabsCount } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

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
  { value: 'outlining', label: '目录编排' },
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
  // 页面级提示只用于抽屉关闭后的结果（如删除成功）；抽屉/弹窗内的操作结果显示在各自内部，避免被遮罩挡住
  const [feedback, setFeedback] = useState<AdminFeedback | null>(null);
  const [drawerFeedback, setDrawerFeedback] = useState<AdminFeedback | null>(null);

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
  const [transferError, setTransferError] = useState('');

  // Archive / restore busy
  const [archivingBusy, setArchivingBusy] = useState(false);

  // Safe delete modal (opened from drawer footer)
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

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
    setTransferError('');
    setDrawerFeedback(null);
    try {
      await adminApi.transferProject(detailData.id, {
        new_owner_id: transferNewOwnerId,
        reason: transferReason.trim() || undefined,
      });
      const targetUser = ownerOptions.find((o) => o.id === transferNewOwnerId);
      setDrawerFeedback({
        type: 'success',
        text: `负责人已变更为 ${targetUser?.name || transferNewOwnerId}`,
      });
      setTransferModalOpen(false);
      setTransferNewOwnerId('');
      setTransferReason('');
      void loadProjects();
      void openProjectDrawer(detailData.id);
    } catch (e) {
      setTransferError(getApiErrorMessage(e, '变更负责人失败'));
    } finally {
      setTransferBusy(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!detailData || archivingBusy) return;
    setArchivingBusy(true);
    setDrawerFeedback(null);
    try {
      if (detailData.status === 'archived') {
        await adminApi.restoreProject(detailData.id);
        setDrawerFeedback({ type: 'success', text: '项目已恢复' });
      } else {
        await adminApi.archiveProject(detailData.id);
        setDrawerFeedback({ type: 'success', text: '项目已归档' });
      }
      void loadProjects();
      void openProjectDrawer(detailData.id);
    } catch (e) {
      setDrawerFeedback({ type: 'error', text: getApiErrorMessage(e, '更新项目归档状态失败') });
    } finally {
      setArchivingBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!detailData || deleteConfirmInput.trim() !== detailData.name || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    setFeedback(null);
    try {
      const deletedId = detailData.id;
      await adminApi.deleteProject(deletedId, detailData.name);
      removeProject(deletedId);
      setFeedback({ type: 'success', text: `项目「${detailData.name}」已删除` });
      setDeleteModalOpen(false);
      setDeleteConfirmInput('');
      closeDrawer();
      setDetailData(null);
      void loadProjects();
    } catch (e) {
      setDeleteError(getApiErrorMessage(e, '删除项目失败'));
    } finally {
      setDeleteBusy(false);
    }
  };

  const closeDrawer = () => {
    setDetailProjectId(null);
    setDrawerFeedback(null);
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const detailCheck = detailData?.latest_check ?? detailData?.check ?? null;

  return (
    <div className="flex flex-col gap-4">
      {feedback && <AdminFeedbackCallout feedback={feedback} onClose={() => setFeedback(null)} />}

      {/* Main Clean Single-Table Card */}
      <Card asChild>
        <section className="gap-3.5 px-4 md:px-5">
          {/* Compact Summary Header */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
            <div className="flex min-w-0 flex-[1_1_240px] flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
              <span>
                共 <strong className="text-foreground">{formatExactNumber(total)}</strong> 个项目
              </span>
              <span className="max-md:hidden">·</span>
              <span>
                进行中 <strong className="text-foreground">{formatExactNumber(summary.projects_in_progress ?? countInProgressProjects(summary.by_status))}</strong>
              </span>
              <span className="max-md:hidden">·</span>
              <span>
                累计 <strong className="text-foreground">{formatWords(summary.words_total)}</strong>
              </span>
              <span className="max-md:hidden">·</span>
              <span>
                消耗 <strong className="text-foreground">{formatCompactNumber(summary.tokens_total)}</strong> Token
                {summary.cost_total != null && (
                  <strong className="ml-1.5 text-teal">{formatCost(summary.cost_total)}</strong>
                )}
              </span>
            </div>

            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void loadProjects()}
              disabled={loading}
            >
              <RefreshCw className={cn(loading && 'animate-spin')} />
              <span>刷新</span>
            </Button>
          </div>

          {/* 筛选条：手机端搜索框与升降序按钮占一行，四个下拉两两成行；桌面端单行排列、放不下时换行 */}
          <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-center">
            <div className="col-span-2 flex gap-2 md:contents">
              <InputGroup size="sm" className="min-w-0 flex-1 md:w-55 md:flex-none">
                <InputGroupAddon>
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索项目名称..."
                />
              </InputGroup>

              <Tooltip
                content={sortOrder === 'desc' ? '当前降序，点击切换升序' : '当前升序，点击切换降序'}
                wrapperClassName="shrink-0 md:order-last"
              >
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'))}
                >
                  <ArrowDownUp />
                  <span>{sortOrder === 'desc' ? '降序' : '升序'}</span>
                </Button>
              </Tooltip>
            </div>

            <Select
              value={toSelectValue(ownerId)}
              onValueChange={(v) => {
                setOwnerId(fromSelectValue(v));
                setPage(1);
              }}
            >
              <SelectTrigger size="sm" className="md:w-37.5" aria-label="按负责人筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={SELECT_EMPTY_VALUE}>全部负责人</SelectItem>
                {ownerOptions.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.name}
                    {!o.is_active ? '（已停用）' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={toSelectValue(statusFilter)}
              onValueChange={(v) => {
                setStatusFilter(fromSelectValue(v));
                setPage(1);
              }}
            >
              <SelectTrigger size="sm" className="md:w-31" aria-label="按阶段状态筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STATUS_FILTER_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={toSelectValue(opt.value)}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={toSelectValue(riskFilter)}
              onValueChange={(v) => {
                setRiskFilter(fromSelectValue(v));
                setPage(1);
              }}
            >
              <SelectTrigger size="sm" className="md:w-33" aria-label="按合规风险等级筛选">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RISK_FILTER_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={toSelectValue(opt.value)}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={sortBy}
              onValueChange={(v) => {
                setSortBy(v as typeof sortBy);
                setPage(1);
              }}
            >
              <SelectTrigger size="sm" className="md:w-30.5" aria-label="排序维度">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORT_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    按{opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {error && (
            <Alert variant="danger">
              <AlertCircle />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {/* 手机端每个项目一张卡片（整卡点开详情，操作带文字）；桌面端表格 */}
          {isMobile ? (
            loading && items.length === 0 ? (
              <Empty className="gap-2 py-10">
                <Spinner aria-hidden="true" className="size-5 text-primary" />
                <div className="text-xs text-muted-foreground">正在加载全部项目...</div>
              </Empty>
            ) : items.length === 0 ? (
              <Empty className="gap-2 py-10 text-sm text-muted-foreground">
                <FolderKanban className="size-7 text-muted-foreground/50" />
                <div>当前筛选条件下暂无标书项目</div>
              </Empty>
            ) : (
              <ItemGroup>
                {items.map((p) => {
                  const st = getProjectStatusMeta(p.status, p.workflow);
                  const riskMeta = getRiskLevelMeta(p.check?.risk_level);
                  const countdown = formatDeadlineCountdown(p.tender?.days_left);
                  return (
                    <Item key={p.id} variant="outline" size="sm" className="gap-y-2">
                      <div className="flex min-w-0 basis-full flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ItemButton onClick={() => void openProjectDrawer(p.id)} className="font-semibold text-foreground">
                            {p.name}
                          </ItemButton>
                          <Badge variant={st.tone} className="h-4.75 text-2xs">
                            <BadgeDot color={st.dot} className="size-1.25" />
                            {st.label}
                          </Badge>
                        </div>
                        {p.tender?.project_code && (
                          <span className="font-mono text-2xs text-muted-foreground">{p.tender.project_code}</span>
                        )}
                        {p.tender?.procurement_unit && (
                          <span className="truncate text-xs text-body" title={p.tender.procurement_unit}>
                            {p.tender.procurement_unit}
                          </span>
                        )}
                      </div>
                      <dl className="grid basis-full grid-cols-3 gap-2 text-xs">
                        <div className="min-w-0">
                          <dt className="text-2xs text-muted-foreground">负责人</dt>
                          <dd className="truncate font-medium text-foreground">{p.owner ? p.owner.name : '未指定'}</dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-2xs text-muted-foreground">编写进度</dt>
                          <dd className="font-semibold text-foreground tabular-nums">
                            {p.chapters_generated} / {p.chapters_total} 章
                          </dd>
                        </div>
                        <div className="min-w-0">
                          <dt className="text-2xs text-muted-foreground">合规风险</dt>
                          <dd>
                            <Badge variant={p.check ? riskMeta.tone : 'neutral'} className="h-4.75 text-2xs">
                              {p.check ? riskMeta.label : '未审查'}
                            </Badge>
                          </dd>
                        </div>
                      </dl>
                      <ItemActions className="basis-full justify-between border-t border-muted pt-2">
                        <span className="text-xs text-muted-foreground">
                          {countdown ? (
                            <Badge variant={countdown.tone} className="h-4.5 px-1.5 py-0 text-2xs">
                              {countdown.label}
                            </Badge>
                          ) : (
                            <span title={formatDateTime(p.updated_at || p.last_usage_at)}>
                              更新于 {formatRelativeTime(p.updated_at || p.last_usage_at)}
                            </span>
                          )}
                        </span>
                        <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-1.5">
                          <Button variant="soft" size="sm" type="button" onClick={() => handleEnterProjectReview(p)}>
                            <span>进入审阅</span>
                            <ArrowRight />
                          </Button>
                          <Button variant="secondary" size="sm" type="button" onClick={() => void openProjectDrawer(p.id)}>
                            <Eye />
                            <span>详情</span>
                          </Button>
                        </div>
                      </ItemActions>
                    </Item>
                  );
                })}
              </ItemGroup>
            )
          ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-52.5">项目名称与阶段</TableHead>
                <TableHead className="min-w-50">招标摘要</TableHead>
                <TableHead className="min-w-28.75">负责人</TableHead>
                <TableHead className="text-right">编写进度</TableHead>
                <TableHead className="min-w-32.5">合规风险</TableHead>
                <TableHead className="text-right">Token / 参考费用</TableHead>
                <TableHead>最近更新</TableHead>
                <TableHead stickyEnd className="text-right md:min-w-34.5">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && items.length === 0 ? (
                <TableEmpty colSpan={8} className="px-4 py-12 text-center">
                  <Spinner aria-hidden="true" className="mx-auto mt-0 mb-2 size-5 text-primary" />
                  <div className="text-xs text-muted-foreground">正在加载全部项目...</div>
                </TableEmpty>
              ) : items.length === 0 ? (
                <TableEmpty colSpan={8} className="px-4 py-12 text-center text-muted-foreground">
                  <FolderKanban className="mx-auto mt-0 mb-2 size-7 text-muted-foreground/50" />
                  <div>当前筛选条件下暂无标书项目</div>
                </TableEmpty>
              ) : (
                items.map((p) => {
                  const st = getProjectStatusMeta(p.status, p.workflow);
                  const riskMeta = getRiskLevelMeta(p.check?.risk_level);
                  const countdown = formatDeadlineCountdown(p.tender?.days_left);
                  const hasTenderInfo = Boolean(
                    p.tender?.procurement_unit || p.tender?.budget_display || p.tender?.bid_deadline,
                  );

                  return (
                    <TableRow
                        className="cursor-pointer"
                      key={p.id}
                      onClick={() => void openProjectDrawer(p.id)}
                    >
                      <TableCell>
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-foreground">{p.name}</span>
                            <Badge variant={st.tone} className="h-4.75 text-2xs">
                              <BadgeDot color={st.dot} className="size-1.25" />
                              {st.label}
                            </Badge>
                          </div>
                          {p.tender?.project_code && (
                            <span className="font-mono text-2xs text-muted-foreground">
                              {p.tender.project_code}
                            </span>
                          )}
                        </div>
                      </TableCell>

                      <TableCell>
                        {hasTenderInfo ? (
                          <div className="flex flex-col gap-1 text-xs">
                            {p.tender?.procurement_unit && (
                              <div
                                  className="max-w-55 truncate text-body"
                                title={p.tender.procurement_unit}
                              >
                                {p.tender.procurement_unit}
                              </div>
                            )}
                            <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                              {p.tender?.budget_display && (
                                <span className="font-medium text-foreground">
                                  {p.tender.budget_display}
                                </span>
                              )}
                              {countdown && (
                                <Badge variant={countdown.tone} className="h-4.5 px-1.5 py-0 text-2xs">
                                  {countdown.label}
                                </Badge>
                              )}
                              {!countdown && p.tender?.bid_deadline_date && (
                                <span className="text-2xs text-muted-foreground">
                                  截标 {p.tender.bid_deadline_date}
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">未提取招标摘要</span>
                        )}
                      </TableCell>

                      <TableCell className="whitespace-nowrap">
                        {p.owner ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="font-medium text-foreground">{p.owner.name}</span>
                            {!p.owner.is_active && (
                              <Badge variant="danger" className="h-4.5 px-1.5 py-0 text-2xs">
                                <UserX /> 停用
                              </Badge>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">未指定</span>
                        )}
                      </TableCell>

                      <TableCell className="whitespace-nowrap text-right tabular-nums">
                        <div className="font-semibold text-foreground">
                          {p.chapters_generated} / {p.chapters_total} 章
                        </div>
                        <div className="text-2xs text-muted-foreground">
                          {formatWords(p.words_total)}
                        </div>
                      </TableCell>

                      <TableCell>
                        {p.check ? (
                          <div className="flex flex-col items-start gap-1">
                            <div className="inline-flex items-center gap-1.5">
                              <Badge variant={riskMeta.tone} className="h-4.75 text-2xs">
                                {riskMeta.label}
                              </Badge>
                              {typeof p.check.composite_score === 'number' && (
                                <span className="text-2xs text-muted-foreground tabular-nums">
                                  {Math.round(p.check.composite_score)} 分
                                </span>
                              )}
                            </div>
                            {(p.check.veto || (p.check.veto_count ?? 0) > 0) && (
                              <span className="text-2xs font-medium text-destructive">
                                含 {Math.max(1, p.check.veto_count ?? 0)} 项否决风险
                              </span>
                            )}
                          </div>
                        ) : (
                          <Badge variant="neutral" className="h-4.75 text-2xs">
                            未审查
                          </Badge>
                        )}
                      </TableCell>

                      <TableCell className="whitespace-nowrap text-right tabular-nums">
                        <div className="font-semibold text-foreground">
                          {formatCompactNumber(p.tokens_total)}
                        </div>
                        <div className={cn('text-2xs', p.cost != null ? 'text-teal' : 'text-muted-foreground')}>
                          {formatCost(p.cost, '—')}
                        </div>
                      </TableCell>

                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        <span title={formatDateTime(p.updated_at || p.last_usage_at)}>
                          {formatRelativeTime(p.updated_at || p.last_usage_at)}
                        </span>
                      </TableCell>

                      <TableCell
                        stickyEnd
                        className="text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                              variant="soft"
                              size="sm"
                            type="button"
                            onClick={() => handleEnterProjectReview(p)}
                            className="h-6.5 px-2.5 py-0"
                          >
                            <span>进入审阅</span>
                            <ArrowRight />
                          </Button>
                          <Button
                              variant="secondary"
                              size="sm"
                            type="button"
                            onClick={() => void openProjectDrawer(p.id)}
                            className="h-6.5 px-2.5 py-0"
                          >
                            <Eye />
                            <span>详情</span>
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
          )}

          <PaginationBar page={page} totalPages={totalPages} onPageChange={setPage} disabled={loading} />
        </section>
      </Card>

      {/* ==================== RIGHT SLIDE-OVER: PROJECT INSIGHT DRAWER ==================== */}
      <Sheet
        open={Boolean(detailProjectId)}
        onOpenChange={(next) => {
          if (!next) closeDrawer();
        }}
      >
        <SheetContent side="right" className="w-[min(720px,94vw)]">
          <SheetHeader>
            <SheetTitle>{detailData?.name || '项目透视详情'}</SheetTitle>
            <SheetDescription>
              {detailData
                ? `负责人：${detailData.owner?.name || '未指定'} · 阶段：${getProjectStatusMeta(detailData.status, detailData.workflow).label} · 更新于 ${formatRelativeTime(detailData.updated_at)}`
                : '正在加载项目透视详情...'}
            </SheetDescription>
            {detailData && (
              <SheetHeaderActions>
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => handleEnterProjectReview(detailData)}
                >
                  <span>进入审阅</span>
                  <ArrowRight />
                </Button>
              </SheetHeaderActions>
            )}
          </SheetHeader>

          <SheetBody>
            {detailLoading ? (
              <Empty className="px-4 py-16">
                <Spinner className="size-6 text-primary" />
              </Empty>
            ) : detailError ? (
              <Alert variant="danger">
                <AlertDescription>{detailError}</AlertDescription>
              </Alert>
            ) : detailData ? (
              <div className="flex flex-col gap-5">
                {/* 顶部指标：合规风险只在下方「最新合规风险评估」里展示一次 */}
                <div
                  className="grid grid-cols-1 gap-3 md:grid-cols-2"
                >
                  <KpiCard
                    tone="primary"
                    label="标书编写进度"
                    size="sm"
                    value={formatWords(detailData.words_total)}
                    meta={`已生成 ${detailData.chapters_generated ?? 0} / ${detailData.chapters_total ?? 0} 章`}
                  />
                  <KpiCard
                    tone="warning"
                    label="累计 Token 与参考费用"
                    size="sm"
                    value={formatCompactNumber(detailData.tokens_total)}
                    meta={`${detailData.cost != null ? `参考费用 ${formatCost(detailData.cost)}` : '未配置单价'} · ${formatExactNumber(detailData.llm_calls)} 次调用`}
                  />
                </div>

                {/* 1. Tender Key Info Card */}
                <section
                  className="flex flex-col gap-2.5 rounded-lg border bg-muted/50 px-4 py-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="m-0 inline-flex items-center gap-2 leading-snug font-semibold text-foreground text-sm">
                      <Building2 className="size-3.5 text-primary" />
                      <span>招标关键信息</span>
                    </h4>
                    {(() => {
                      const cd = formatDeadlineCountdown(detailData.tender?.days_left);
                      return cd ? <Badge variant={cd.tone}>{cd.label}</Badge> : null;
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
                        className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs md:grid-cols-2"
                      >
                        <div>
                          <span className="text-muted-foreground">采购单位：</span>
                          <span className="font-medium text-foreground">
                            {detailData.tender.procurement_unit || '—'}
                          </span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">项目编号：</span>
                          <span className="font-mono text-foreground">
                            {detailData.tender.project_code || '—'}
                          </span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">预算 / 限价：</span>
                          <span className="font-medium text-foreground">
                            {detailData.tender.budget_display ||
                              (detailData.tender.max_price_yuan != null
                                ? `¥${formatExactNumber(detailData.tender.max_price_yuan)}`
                                : '—')}
                          </span>
                        </div>
                        <div>
                          <span className="text-muted-foreground">采购方式：</span>
                          <span className="text-foreground">
                            {detailData.tender.procurement_method || '—'}
                          </span>
                        </div>
                        <div className="col-span-full">
                          <span className="text-muted-foreground">截标时间：</span>
                          <span className="font-medium text-foreground">
                            <CalendarClock className="mr-1 inline size-3 -translate-y-px" />
                            {detailData.tender.bid_deadline || detailData.tender.bid_deadline_date || '—'}
                          </span>
                        </div>
                      </div>
                      {detailData.tender.project_overview && (
                        <div
                          className="border-t border-t-border pt-2 text-xs leading-relaxed text-body"
                        >
                          {detailData.tender.project_overview}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="text-xs text-muted-foreground">
                      该项目尚未完成招标解读或未提取到结构化招标摘要。
                    </div>
                  )}
                </section>

                {/* 2. Chapters Progress & Inline Read-Only Preview */}
                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="m-0 inline-flex items-center gap-2 leading-snug font-semibold text-foreground text-sm">
                      <BookOpen className="size-3.5 text-success" />
                      <span>章节进度与正文只读预览</span>
                      <TabsCount>{(detailData.chapters || []).length}</TabsCount>
                    </h4>
                  </div>

                  {(detailData.chapters || []).length === 0 ? (
                    <div
                      className="rounded-md border border-dashed p-4 text-center text-xs text-muted-foreground"
                    >
                      该项目尚未生成标书目录
                    </div>
                  ) : (
                    <div
                      className="overflow-hidden rounded-lg border"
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
                            className={cn(idx < (detailData.chapters || []).length - 1 ? 'border-b border-b-border' : 'border-b-0')}
                            key={ch.id}
                          >
                            <Button
                              variant="ghost"
                              className={cn(
                                'h-auto min-h-10 w-full justify-between gap-2.5 rounded-none px-3 py-2.5 text-left font-normal whitespace-normal focus-visible:-outline-offset-2 disabled:cursor-default disabled:opacity-100',
                                isExpanded
                                  ? 'bg-primary-soft hover:not-disabled:bg-primary-soft'
                                  : 'bg-card hover:not-disabled:bg-muted/50',
                              )}
                              type="button"
                              disabled={!canPreview}
                              aria-expanded={canPreview ? isExpanded : undefined}
                              onClick={() => void handleToggleChapterPreview(detailData.id, ch.id)}
                            >
                              <span className="flex min-w-0 flex-1 items-center gap-2">
                                <span className="inline-flex shrink-0 text-muted-foreground">
                                  {canPreview ? (
                                    isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />
                                  ) : (
                                    <FileText className="size-3.5" />
                                  )}
                                </span>
                                <span
                                  className="truncate text-sm font-medium text-foreground"
                                  title={ch.title}
                                >
                                  {ch.title}
                                </span>
                              </span>
                              <span className="inline-flex shrink-0 items-center gap-2">
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {formatWords(ch.word_count)}
                                </span>
                                <Badge variant={chMeta.tone} className="h-4.75 text-2xs">
                                  {chMeta.label}
                                </Badge>
                              </span>
                            </Button>

                            {isExpanded && (
                              <div
                                className="border-t border-t-border bg-muted/50 px-3.5 py-3"
                              >
                                {isLoadingCh ? (
                                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                    <Spinner aria-hidden="true" className="size-3.5" />
                                    <span>正在读取章节正文...</span>
                                  </div>
                                ) : chErr ? (
                                  <div className="text-xs text-destructive">{chErr}</div>
                                ) : cached?.content ? (
                                  <div
                                    className="max-h-70 overflow-y-auto rounded-sm border bg-card px-3 py-2.5 text-xs leading-relaxed whitespace-pre-wrap break-words text-body"
                                  >
                                    {cached.content}
                                  </div>
                                ) : (
                                  <div className="text-xs text-muted-foreground">该章节暂无正文内容</div>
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
                  className="flex flex-col gap-2 rounded-lg border bg-muted/50 px-4 py-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="m-0 inline-flex items-center gap-2 leading-snug font-semibold text-foreground text-sm">
                      {detailCheck?.risk_level === 'high' || detailCheck?.veto ? (
                        <ShieldAlert className="size-3.5 text-destructive" />
                      ) : (
                        <ShieldCheck className="size-3.5 text-success" />
                      )}
                      <span>最新合规风险评估</span>
                    </h4>
                    {detailCheck?.checked_at && (
                      <span className="text-xs text-muted-foreground">{formatDateTime(detailCheck.checked_at, true)}</span>
                    )}
                  </div>

                  {detailCheck ? (
                    <>
                      <div className="flex flex-wrap items-center gap-2.5 text-xs">
                        <Badge variant={getRiskLevelMeta(detailCheck.risk_level).tone}>
                          {getRiskLevelMeta(detailCheck.risk_level).label}
                        </Badge>
                        {typeof detailCheck.composite_score === 'number' && (
                          <span>
                            综合风险分：<strong>{Math.round(detailCheck.composite_score)}</strong> / 100
                          </span>
                        )}
                        {typeof detailCheck.coverage === 'number' && (
                          <span className="text-muted-foreground">
                            条款覆盖率：{Math.round(detailCheck.coverage * (detailCheck.coverage <= 1 ? 100 : 1))}%
                          </span>
                        )}
                        {detailCheck.coverage && typeof detailCheck.coverage === 'object' && (
                          <span className="text-muted-foreground">
                            已评估维度：{detailCheck.coverage.assessed ?? 0} / {detailCheck.coverage.total ?? 0}
                            {(detailCheck.coverage.missing_dimensions || []).length > 0
                              ? `（未覆盖：${detailCheck.coverage.missing_dimensions!.slice(0, 3).join('、')}）`
                              : ''}
                          </span>
                        )}
                      </div>
                      {(detailCheck.veto_reasons || []).length > 0 && (
                        <div
                          className="mt-1 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2.5 text-destructive-strong"
                        >
                          <div className="mb-1 text-xs font-semibold">
                            一票否决 / 重大废标风险项：
                          </div>
                          <ul className="m-0 list-disc pl-5 text-xs leading-relaxed">
                            {(detailCheck.veto_reasons || []).map((reason, i) => (
                              <li key={i}>{reason}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="text-xs text-muted-foreground">
                      尚未执行合规风险评估。进入项目审阅后可在「合规审查」模块生成评估报告。
                    </div>
                  )}
                </section>

                {/* 4. Usage By Scene Breakdown */}
                <section className="flex flex-col gap-2">
                  <h4 className="m-0 inline-flex items-center gap-2 leading-snug font-semibold text-foreground text-sm">
                    按业务环节 Token 与参考费用拆解
                  </h4>
                  <HorizontalShareBars
                    emptyText="该项目暂无分环节用量记录"
                    items={(detailData.usage_by_scene || []).map((s) => {
                      const tok = s.total_tokens ?? s.tokens ?? 0;
                      return {
                        key: s.scene,
                        label: getSceneLabel(s.scene, s.label),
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
          </SheetBody>

          {drawerFeedback && (
            <SheetNotice>
              <AdminFeedbackCallout feedback={drawerFeedback} onClose={() => setDrawerFeedback(null)} />
            </SheetNotice>
          )}

          {detailData && (
            <SheetFooter>
              <div className="flex flex-wrap items-center gap-2">
                {canManage && (
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setTransferNewOwnerId('');
                        setTransferReason('');
                        setTransferError('');
                        setTransferModalOpen(true);
                      }}
                    >
                      <ArrowRightLeft />
                      <span>变更负责人</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={archivingBusy}
                      onClick={() => void handleToggleArchive()}
                    >
                      {detailData.status === 'archived' ? <RotateCcw /> : <Archive />}
                      <span>{detailData.status === 'archived' ? '恢复项目' : '归档'}</span>
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setDeleteConfirmInput('');
                        setDeleteError('');
                        setDeleteModalOpen(true);
                      }}
                    >
                      <Trash2 />
                      <span>删除项目</span>
                    </Button>
                  </>
                )}
              </div>
              <Button variant="secondary" size="sm" type="button" onClick={closeDrawer} className="ml-auto">
                关闭
              </Button>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>

      {/* Change Owner Modal */}
      <Dialog
        open={transferModalOpen}
        onOpenChange={(next) => {
          if (!next) setTransferModalOpen(false);
        }}
      >
        <DialogContent size="sm" dismissible={!transferBusy}>
          <DialogHeader>
            <DialogTitle>变更项目负责人</DialogTitle>
            <DialogDescription>{detailData ? `项目：${detailData.name}` : null}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-col gap-3.5">
              <Alert variant="info" size="sm">
                <AlertDescription className="leading-relaxed">
                  当前负责人：<strong>{detailData?.owner?.name || '未指定'}</strong>
                  {detailData?.owner?.email ? `（${detailData.owner.email}）` : ''}。变更后新负责人将接管该项目的读写权限。
                </AlertDescription>
              </Alert>

              <FieldGroup className="gap-3.5">
                <Field>
                  <FieldLabel htmlFor="admin-transfer-owner">选择新负责人（仅启用账号）</FieldLabel>
                  <Select value={transferNewOwnerId} onValueChange={setTransferNewOwnerId}>
                    <SelectTrigger id="admin-transfer-owner">
                      <SelectValue placeholder="请选择接收成员..." />
                    </SelectTrigger>
                    <SelectContent>
                      {activeOwnerOptions
                        .filter((o) => o.id !== detailData?.owner?.id)
                        .map((o) => (
                          <SelectItem key={o.id} value={o.id}>
                            {o.name} ({o.email})
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </Field>

                <Field>
                  <FieldLabel htmlFor="admin-transfer-reason">变更说明（选填，记入操作日志）</FieldLabel>
                  <Input
                    id="admin-transfer-reason"
                    type="text"
                    value={transferReason}
                    onChange={(e) => setTransferReason(e.target.value)}
                    placeholder="如：项目协作分工调整"
                  />
                </Field>
              </FieldGroup>

              {transferError && (
                <Alert variant="danger">
                  <AlertCircle />
                  <AlertDescription>{transferError}</AlertDescription>
                </Alert>
              )}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" type="button" disabled={transferBusy} onClick={() => setTransferModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              type="button"
              disabled={!transferNewOwnerId || transferBusy}
              onClick={() => void handleConfirmTransfer()}
            >
              {transferBusy ? '变更中...' : '确认变更'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Safe Delete Confirmation Modal */}
      <Dialog
        open={deleteModalOpen}
        onOpenChange={(next) => {
          if (!next) setDeleteModalOpen(false);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>删除标书项目（不可恢复）</DialogTitle>
            <DialogDescription>将同时取消运行中任务并清除关联章节、分析结果与文档文件</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="flex flex-col gap-3">
              <Alert variant="danger" size="sm">
                <AlertDescription className="leading-relaxed">
                  即将永久删除项目 <strong>「{detailData?.name}」</strong>（负责人 {detailData?.owner?.name || '未知'}，共 {detailData?.chapters_total ?? 0} 章 / {formatWords(detailData?.words_total)}），删除记录会写入操作日志。
                </AlertDescription>
              </Alert>
              <Field>
                <FieldLabel htmlFor="admin-delete-confirm" className="block">
                  请输入完整项目名称 <code className="text-destructive">{detailData?.name}</code> 以确认：
                </FieldLabel>
                <Input
                  id="admin-delete-confirm"
                  type="text"
                  value={deleteConfirmInput}
                  onChange={(e) => setDeleteConfirmInput(e.target.value)}
                  placeholder={detailData?.name || ''}
                  autoFocus
                />
              </Field>

              {deleteError && (
                <Alert variant="danger">
                  <AlertCircle />
                  <AlertDescription>{deleteError}</AlertDescription>
                </Alert>
              )}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" type="button" onClick={() => setDeleteModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              type="button"
              disabled={!detailData || deleteConfirmInput.trim() !== detailData.name || deleteBusy}
              onClick={() => void handleConfirmDelete()}
            >
              {deleteBusy ? '删除中...' : '确认删除'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
