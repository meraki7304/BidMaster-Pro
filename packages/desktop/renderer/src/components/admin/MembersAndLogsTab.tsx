import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  RefreshCw,
  ScrollText,
  Search,
  Shield,
  UserX,
  Users,
} from 'lucide-react';
import {
  adminApi,
  getApiErrorMessage,
  type AdminAuditLogItem,
  type AdminAuditMetaResponse,
  type AdminMemberDetailResponse,
  type AdminMemberItem,
  type AdminSessionItem,
} from '../../services/api';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';
import { ADMIN_PERMISSIONS, getRoleDisplayLabel, hasPermission } from '../../utils/permissions';
import AdminFeedbackCallout, { type AdminFeedback } from './AdminFeedbackCallout';
import { HorizontalShareBars, MiniSparkline } from './AdminCharts';
import {
  AUDIT_CATEGORY_LABELS,
  AUDIT_RESULT_META,
  formatCompactNumber,
  formatCost,
  formatDateTime,
  formatExactNumber,
  formatRelativeTime,
  formatWords,
  getAuditCategoryLabel,
  getDateRangeStrings,
  getProjectStatusMeta,
  getSceneLabel,
} from './adminFormatters';
import KpiCard from '@/components/common/KpiCard';
import PaginationBar from '@/components/common/PaginationBar';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge, BadgeDot } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Empty } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Item, ItemActions, ItemButton, ItemGroup } from '@/components/ui/item';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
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
  SheetNotice,
  SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { cn } from '@/lib/utils';

type MembersLogsSubTab = 'members' | 'sessions' | 'audit';

const AUDIT_ACTION_LABELS: Record<string, string> = {
  'auth.login.success': '账号登录成功',
  'auth.login.failure': '账号登录失败',
  'auth.feishu.login.success': '飞书登录成功',
  'auth.feishu.login.failure': '飞书登录失败',
  'auth.logout': '退出登录',
  'auth.password.change': '修改登录密码',
  'permission.denied': '越权访问拦截',
  'session.revoke': '强制下线单个会话',
  'session.revoke_all': '强制下线成员全部会话',
  'project.create': '新建标书项目',
  'project.update': '更新标书项目',
  'project.transfer': '变更项目负责人',
  'project.archive': '归档标书项目',
  'project.restore': '恢复归档项目',
  'project.delete': '删除标书项目',
  'usage.pricing.update': '更新模型单价',
  'role.create': '新建角色',
  'role.update': '更新角色信息',
  'role.delete': '删除角色',
  'role.permissions.assign': '授予角色权限',
  'role.permissions.remove': '收回角色权限',
  'user.create': '新建成员账号',
  'user.update': '更新成员资料',
  'user.enable': '启用成员账号',
  'user.disable': '停用成员账号',
  'user.delete': '删除成员账号',
  'user.roles.update': '调整成员角色',
  'user.identity.unbind': '解绑飞书账号',
  'company.profile.create': '新建企业档案',
  'company.profile.update': '更新企业档案',
  'company.profile.delete': '删除企业档案',
  'company.asset.upload': '上传企业证照原件',
  'company.asset.update': '更新企业证照信息',
  'company.asset.delete': '删除企业证照原件',
  'knowledge.create': '新建知识库',
  'knowledge.upload': '上传知识库文档',
  'knowledge.delete': '删除知识库或文档',
  'llm.provider.create': '新增模型平台',
  'llm.provider.update': '更新模型平台',
  'llm.provider.delete': '删除模型平台',
  'llm.binding.update': '切换默认 AI 模型',
  'llm.embedding.update': '更新检索模型',
  'llm.agent.update': '更新智能体配置',
  'llm.agent.reset': '重置智能体配置',
  'llm.usage.reset': '清空用量统计',
  'monitor.task.create': '新建监控任务',
  'monitor.task.update': '修改监控任务',
  'monitor.task.toggle': '启停监控任务',
  'monitor.task.delete': '删除监控任务',
  'notice.delete': '删除标讯',
};

function getAuditActionLabel(action?: string | null): string {
  const key = String(action || '').trim().toLowerCase();
  if (!key) return '未知操作';
  return AUDIT_ACTION_LABELS[key] || action || '未知操作';
}

interface MembersAndLogsTabProps {
  initialSubTab?: string;
  onConsumedInitialAction?: () => void;
}


export default function MembersAndLogsTab({
  initialSubTab,
  onConsumedInitialAction,
}: MembersAndLogsTabProps) {
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const canReadMembers = hasPermission(user, ADMIN_PERMISSIONS.MEMBERS_READ, authRequired);
  const canManageSessions = hasPermission(user, ADMIN_PERMISSIONS.SESSIONS_MANAGE, authRequired);
  const canReadAudit = hasPermission(user, ADMIN_PERMISSIONS.AUDIT_READ, authRequired);

  const availableSubTabs = useMemo(() => {
    const list: Array<{ key: MembersLogsSubTab; label: string; icon: React.ReactNode }> = [];
    if (canReadMembers) list.push({ key: 'members', label: '团队成员', icon: <Users className="size-3.5" /> });
    if (canManageSessions && authRequired) {
      list.push({ key: 'sessions', label: '在线会话', icon: <MonitorSmartphone className="size-3.5" /> });
    }
    if (canReadAudit) list.push({ key: 'audit', label: '操作日志', icon: <ScrollText className="size-3.5" /> });
    return list;
  }, [canReadMembers, canManageSessions, canReadAudit, authRequired]);

  const resolveSub = useCallback(
    (raw?: string): MembersLogsSubTab => {
      if (raw && availableSubTabs.some((t) => t.key === raw)) {
        return raw as MembersLogsSubTab;
      }
      return availableSubTabs[0]?.key || 'members';
    },
    [availableSubTabs],
  );

  const [subTab, setSubTab] = useState<MembersLogsSubTab>(() => resolveSub(initialSubTab));
  // 列表内操作的结果显示在板块顶部；成员详情抽屉内操作的结果显示在抽屉里，避免被遮罩挡住
  const [feedback, setFeedback] = useState<AdminFeedback | null>(null);
  const [drawerFeedback, setDrawerFeedback] = useState<AdminFeedback | null>(null);

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(resolveSub(initialSubTab));
      onConsumedInitialAction?.();
    }
  }, [initialSubTab, resolveSub, onConsumedInitialAction]);

  useEffect(() => {
    if (!availableSubTabs.some((t) => t.key === subTab) && availableSubTabs[0]) {
      setSubTab(availableSubTabs[0].key);
    }
  }, [availableSubTabs, subTab]);

  // ==================== 1. TEAM MEMBERS STATE ====================
  const { isMobile } = useResponsive();
  const [members, setMembers] = useState<AdminMemberItem[]>([]);
  const [membersTotal, setMembersTotal] = useState(0);
  const [membersLoading, setMembersLoading] = useState(false);
  const [membersError, setMembersError] = useState('');
  const [memberSearch, setMemberSearch] = useState('');
  const [debouncedMemberSearch, setDebouncedMemberSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<'' | 'admin' | 'member'>('');
  const [activeFilter, setActiveFilter] = useState<'all' | 'active' | 'disabled'>('all');
  const [memberSort, setMemberSort] = useState<'tokens' | 'words' | 'projects' | 'last_active'>('tokens');
  const [memberRangeDays, setMemberRangeDays] = useState(30);
  const [membersPage, setMembersPage] = useState(1);

  // Member Detail Slide-Over Drawer
  const [detailUser, setDetailUser] = useState<AdminMemberItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailData, setDetailData] = useState<AdminMemberDetailResponse | null>(null);
  const [detailError, setDetailError] = useState('');

  // ==================== 2. ONLINE SESSIONS STATE ====================
  const [sessions, setSessions] = useState<AdminSessionItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState('');
  const [sessionUserFilter, setSessionUserFilter] = useState('');
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const [confirmRevokeKey, setConfirmRevokeKey] = useState<string | null>(null);

  // ==================== 3. AUDIT LOGS STATE ====================
  const initialAuditRange = useMemo(() => getDateRangeStrings(30), []);
  const [auditItems, setAuditItems] = useState<AdminAuditLogItem[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditPage, setAuditPage] = useState(1);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');
  const [auditMeta, setAuditMeta] = useState<AdminAuditMetaResponse | null>(null);
  const [auditCategory, setAuditCategory] = useState('');
  const [auditResult, setAuditResult] = useState('');
  const [auditQuery, setAuditQuery] = useState('');
  const [debouncedAuditQuery, setDebouncedAuditQuery] = useState('');
  const [auditFrom, setAuditFrom] = useState(initialAuditRange.from);
  const [auditTo, setAuditTo] = useState(initialAuditRange.to);
  const [expandedAuditId, setExpandedAuditId] = useState<string | null>(null);
  const [copiedAuditId, setCopiedAuditId] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedMemberSearch(memberSearch.trim());
      setMembersPage(1);
    }, 250);
    return () => window.clearTimeout(t);
  }, [memberSearch]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedAuditQuery(auditQuery.trim());
      setAuditPage(1);
    }, 250);
    return () => window.clearTimeout(t);
  }, [auditQuery]);

  const loadMembers = useCallback(async () => {
    if (!canReadMembers) return;
    setMembersLoading(true);
    setMembersError('');
    try {
      const range = getDateRangeStrings(memberRangeDays);
      const res = await adminApi.listMembers({
        from: range.from,
        to: range.to,
        q: debouncedMemberSearch || undefined,
        role: roleFilter || undefined,
        is_active: activeFilter === 'all' ? undefined : activeFilter === 'active',
        sort: memberSort,
        order: 'desc',
        page: membersPage,
        page_size: 20,
      });
      setMembers(res.data.items || []);
      setMembersTotal(res.data.total || 0);
    } catch (e) {
      setMembersError(getApiErrorMessage(e, '加载团队成员数据失败'));
    } finally {
      setMembersLoading(false);
    }
  }, [canReadMembers, memberRangeDays, debouncedMemberSearch, roleFilter, activeFilter, memberSort, membersPage]);

  const loadSessions = useCallback(async () => {
    if (!canManageSessions || !authRequired) return;
    setSessionsLoading(true);
    setSessionsError('');
    try {
      const res = await adminApi.listSessions({
        user_id: sessionUserFilter || undefined,
        online_only: onlineOnly || undefined,
      });
      setSessions(res.data.items || []);
    } catch (e) {
      setSessionsError(getApiErrorMessage(e, '加载在线会话列表失败'));
    } finally {
      setSessionsLoading(false);
    }
  }, [canManageSessions, authRequired, sessionUserFilter, onlineOnly]);

  const loadAuditLogs = useCallback(async () => {
    if (!canReadAudit) return;
    if (auditFrom && auditTo && auditFrom > auditTo) {
      setAuditError('日志开始日期不能晚于结束日期，请调整时间范围');
      return;
    }
    setAuditLoading(true);
    setAuditError('');
    try {
      const res = await adminApi.listAuditLogs({
        from: auditFrom || undefined,
        to: auditTo || undefined,
        category: auditCategory || undefined,
        result: auditResult || undefined,
        q: debouncedAuditQuery || undefined,
        page: auditPage,
        page_size: 25,
      });
      setAuditItems(res.data.items || []);
      setAuditTotal(res.data.total || 0);
    } catch (e) {
      setAuditError(getApiErrorMessage(e, '加载操作日志失败'));
    } finally {
      setAuditLoading(false);
    }
  }, [canReadAudit, auditFrom, auditTo, auditCategory, auditResult, debouncedAuditQuery, auditPage]);

  useEffect(() => {
    if (subTab === 'members') void loadMembers();
    else if (subTab === 'sessions') {
      void loadSessions();
      if (canReadMembers && members.length === 0) void loadMembers();
    } else if (subTab === 'audit') {
      void loadAuditLogs();
      if (!auditMeta) {
        adminApi
          .getAuditMeta()
          .then((res) => setAuditMeta(res.data))
          .catch(() => undefined);
      }
    }
  }, [subTab, loadMembers, loadSessions, loadAuditLogs, canReadMembers, members.length, auditMeta]);

  const closeMemberDrawer = () => {
    setDetailUser(null);
    setDrawerFeedback(null);
  };

  const handleOpenMemberDrawer = async (m: AdminMemberItem) => {
    setDetailUser(m);
    setDrawerFeedback(null);
    setDetailData(null);
    setDetailError('');
    setDetailLoading(true);
    try {
      const range = getDateRangeStrings(memberRangeDays);
      const res = await adminApi.getMemberDetail(m.user_id, { from: range.from, to: range.to });
      setDetailData(res.data);
    } catch (e) {
      setDetailError(getApiErrorMessage(e, '加载成员详情失败'));
    } finally {
      setDetailLoading(false);
    }
  };

  const handleRevokeSession = async (session: AdminSessionItem) => {
    if (session.is_current || revokingId) return;
    setConfirmRevokeKey(null);
    setRevokingId(session.session_id);
    setFeedback(null);
    try {
      await adminApi.revokeSession(session.session_id);
      setFeedback({ type: 'success', text: `已强制下线 ${session.user_name} 的会话（${session.client_ip || session.device || '未知终端'}）` });
      void loadSessions();
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '强制下线失败') });
    } finally {
      setRevokingId('');
    }
  };

  const handleRevokeAllUserSessions = async (userId: string, userName: string, fromDrawer = false) => {
    if (revokingId) return;
    const report = fromDrawer ? setDrawerFeedback : setFeedback;
    setConfirmRevokeKey(null);
    setRevokingId(`all:${userId}`);
    report(null);
    try {
      const res = await adminApi.revokeUserSessions(userId);
      report({
        type: 'success',
        text: `已强制下线 ${userName} 的 ${res.data?.revoked ?? 0} 个其他会话`,
      });
      void loadSessions();
    } catch (e) {
      report({ type: 'error', text: getApiErrorMessage(e, '强制下线全部会话失败') });
    } finally {
      setRevokingId('');
    }
  };

  const auditCategoryOptions = useMemo(() => {
    const map = new Map<string, string>(Object.entries(AUDIT_CATEGORY_LABELS));
    if (Array.isArray(auditMeta?.categories)) {
      for (const entry of auditMeta.categories) {
        if (typeof entry === 'string') {
          if (!map.has(entry)) map.set(entry, getAuditCategoryLabel(entry));
        } else if (entry?.key || entry?.code) {
          const k = entry.key || entry.code || '';
          map.set(k, entry.label || getAuditCategoryLabel(k));
        }
      }
    }
    return Array.from(map.entries()).map(([key, label]) => ({ key, label }));
  }, [auditMeta]);

  const handleCopyAuditJson = async (id: string, detail: Record<string, unknown> | null | undefined) => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(detail ?? {}, null, 2));
      setCopiedAuditId(id);
      window.setTimeout(() => setCopiedAuditId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  // 会话的行内操作（桌面表格与手机卡片共用）：破坏性操作在任何宽度下都带文字
  const renderSessionActions = (s: AdminSessionItem) => (
    <div className="flex flex-nowrap items-center gap-1.5">
      {confirmRevokeKey === `one:${s.session_id}` ? (
        <>
          <Button
              variant="danger"
              size="sm"
            type="button"
            disabled={Boolean(revokingId)}
            onClick={() => void handleRevokeSession(s)}
          >
            <span>{revokingId === s.session_id ? '处理中...' : '确认下线'}</span>
          </Button>
          <Button
              variant="secondary"
              size="sm"
            type="button"
            disabled={Boolean(revokingId)}
            onClick={() => setConfirmRevokeKey(null)}
          >
            取消
          </Button>
        </>
      ) : confirmRevokeKey === `all:${s.session_id}` ? (
        <>
          <Button
              variant="danger"
              size="sm"
            type="button"
            disabled={Boolean(revokingId)}
            onClick={() => void handleRevokeAllUserSessions(s.user_id, s.user_name)}
          >
            <span>{revokingId === `all:${s.user_id}` ? '处理中...' : '确认全部下线'}</span>
          </Button>
          <Button
              variant="secondary"
              size="sm"
            type="button"
            disabled={Boolean(revokingId)}
            onClick={() => setConfirmRevokeKey(null)}
          >
            取消
          </Button>
        </>
      ) : (
        <>
          <Tooltip content="当前会话请通过退出登录结束" disabled={!s.is_current}>
            <Button
              variant="danger"
              size="sm"
              type="button"
              disabled={s.is_current || Boolean(revokingId)}
              onClick={() => setConfirmRevokeKey(`one:${s.session_id}`)}
            >
              <LogOut />
              <span>{revokingId === s.session_id ? '处理中...' : '强制下线'}</span>
            </Button>
          </Tooltip>
          <Tooltip content="强制下线该成员的全部其他会话">
            <Button
              variant="secondary"
              size="sm"
              type="button"
              disabled={Boolean(revokingId)}
              onClick={() => setConfirmRevokeKey(`all:${s.session_id}`)}
            >
              <Shield />
              <span>全部下线</span>
            </Button>
          </Tooltip>
        </>
      )}
    </div>
  );

  // 成员的身份信息与角色徽章（桌面表格与手机卡片共用）；手机卡片里姓名是打开详情的整卡按钮
  const renderMemberIdentity = (m: AdminMemberItem, asCardButton = false) => (
    <div className="flex items-center gap-2.5">
      <span
        className={cn(
          'inline-flex size-7.5 shrink-0 items-center justify-center overflow-hidden rounded-md border text-xs font-bold',
          m.is_active ? 'border-primary-border bg-primary-soft text-primary' : 'border-border bg-muted text-muted-foreground',
        )}
      >
        {m.avatar ? (
          <img className="w-full h-full object-cover" src={m.avatar} alt={m.name} />
        ) : (
          (m.name || '?').slice(0, 1).toUpperCase()
        )}
      </span>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          {asCardButton ? (
            <ItemButton onClick={() => void handleOpenMemberDrawer(m)} className="font-semibold text-foreground">
              {m.name}
            </ItemButton>
          ) : (
            <span className="font-semibold text-foreground">{m.name}</span>
          )}
          {!m.is_active && (
            <Badge variant="danger" className="h-4.5 px-1.5 py-0 text-2xs">
              <UserX /> 已停用
            </Badge>
          )}
        </div>
        <div className="text-2xs text-muted-foreground">{m.email}</div>
      </div>
    </div>
  );

  const renderMemberRoles = (m: AdminMemberItem) => {
    const roleList = Array.isArray(m.roles) ? m.roles : [];
    const providers = Array.isArray(m.auth_providers) ? m.auth_providers : [];
    const hasPwd = Boolean(m.has_password) || providers.includes('password');
    const hasFeishu = providers.includes('feishu');
    return (
      <div className="flex flex-wrap items-center gap-1">
        {roleList.length > 0 ? (
          roleList.map((r, idx) => {
            const rawName = typeof r === 'string' ? r : r.name || r.display_name;
            const isAdminRole = String(rawName || '').trim().toLowerCase() === 'admin';
            const label =
              typeof r === 'string'
                ? getRoleDisplayLabel(r)
                : r.display_name || getRoleDisplayLabel(r.name);
            return (
              <Badge
                  variant={isAdminRole ? 'primary' : 'neutral'}
                key={idx}
                className="h-4.75 text-2xs"
              >
                {label}
              </Badge>
            );
          })
        ) : (
          <Badge
              variant={String(m.role || '').toLowerCase() === 'admin' ? 'primary' : 'neutral'}
            className="h-4.75 text-2xs"
          >
            {getRoleDisplayLabel(m.role)}
          </Badge>
        )}
        {hasPwd && (
          <Badge variant="neutral" className="h-4.5 text-2xs">
            <KeyRound /> 密码
          </Badge>
        )}
        {hasFeishu && (
          <Badge variant="success" className="h-4.5 text-2xs">
            飞书
          </Badge>
        )}
      </div>
    );
  };

  const membersTotalPages = Math.max(1, Math.ceil(membersTotal / 20));
  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / 25));
  const detailTrend = detailData?.daily_trend || detailData?.trend || [];

  return (
    <Tabs value={subTab} onValueChange={(v) => setSubTab(v as MembersLogsSubTab)} className="gap-5">
      {/* Top Clean Segment Switcher */}
      <TabsList aria-label="成员与日志子视图">
        {availableSubTabs.map((t) => (
          <TabsTrigger key={t.key} value={t.key}>
            {t.icon}
            <span>{t.label}</span>
          </TabsTrigger>
        ))}
      </TabsList>

      {feedback && <AdminFeedbackCallout feedback={feedback} onClose={() => setFeedback(null)} />}

      {/* ==================== SEGMENT 1: TEAM MEMBERS ==================== */}
      <TabsContent value="members">
        {subTab === 'members' && canReadMembers && (
          <Card asChild>
            <section className="gap-3.5 px-4 md:px-5">
              {/* 筛选条：手机端搜索框占满首行，下拉与刷新按钮两两成行，统计周期占满末行；桌面端单行排列、刷新靠右 */}
              <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-center">
                <InputGroup size="sm" className="col-span-2 md:w-50">
                  <InputGroupAddon>
                    <Search />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="text"
                    value={memberSearch}
                    onChange={(e) => setMemberSearch(e.target.value)}
                    placeholder="搜索姓名 / 邮箱..."
                  />
                </InputGroup>

                <Select
                  value={toSelectValue(roleFilter)}
                  onValueChange={(v) => {
                    setRoleFilter(fromSelectValue(v) as '' | 'admin' | 'member');
                    setMembersPage(1);
                  }}
                >
                  <SelectTrigger size="sm" className="md:w-28" aria-label="角色筛选">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_EMPTY_VALUE}>全部角色</SelectItem>
                    <SelectItem value="admin">管理员</SelectItem>
                    <SelectItem value="member">普通成员</SelectItem>
                  </SelectContent>
                </Select>

                <Select
                  value={activeFilter}
                  onValueChange={(v) => {
                    setActiveFilter(v as typeof activeFilter);
                    setMembersPage(1);
                  }}
                >
                  <SelectTrigger size="sm" className="md:w-28" aria-label="账号状态筛选">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">全部状态</SelectItem>
                    <SelectItem value="active">仅启用</SelectItem>
                    <SelectItem value="disabled">已停用</SelectItem>
                  </SelectContent>
                </Select>

                <Select
                  value={memberSort}
                  onValueChange={(v) => {
                    setMemberSort(v as typeof memberSort);
                    setMembersPage(1);
                  }}
                >
                  <SelectTrigger size="sm" className="md:w-33" aria-label="排序维度">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tokens">按 Token 消耗</SelectItem>
                    <SelectItem value="words">按产出字数</SelectItem>
                    <SelectItem value="projects">按项目数</SelectItem>
                    <SelectItem value="last_active">按最近活跃</SelectItem>
                  </SelectContent>
                </Select>

                <ToggleGroup
                  type="single"
                  variant="segmented"
                  size="sm"
                  rovingFocus={false}
                  aria-label="统计周期"
                  value={String(memberRangeDays)}
                  onValueChange={(next) => {
                    // 再次点击已选中项时 Radix 给出空值，统计周期始终保持一个取值
                    if (next) setMemberRangeDays(Number(next));
                  }}
                  className="col-span-2 max-md:order-2 max-md:w-full"
                >
                  {[7, 30, 90].map((d) => (
                    <ToggleGroupItem key={d} value={String(d)} className="max-md:flex-1">
                      近 {d} 天
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>

                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void loadMembers()}
                  disabled={membersLoading}
                  className="max-md:order-1 md:ml-auto"
                >
                  <RefreshCw className={cn(membersLoading && 'animate-spin')} />
                  <span>刷新</span>
                </Button>
              </div>

              {membersError && (
                <Alert variant="danger">
                  <AlertDescription>{membersError}</AlertDescription>
                </Alert>
              )}

              {/* 手机端每名成员一张卡片（整卡点开详情）；桌面端表格 */}
              {isMobile ? (
                membersLoading && members.length === 0 ? (
                  <Empty className="py-10">
                    <Spinner aria-hidden="true" className="size-5 text-primary" />
                  </Empty>
                ) : members.length === 0 ? (
                  <Empty className="py-10 text-sm text-muted-foreground">暂无符合条件的成员记录</Empty>
                ) : (
                  <ItemGroup>
                    {members.map((m) => (
                      <Item key={m.user_id} variant="outline" size="sm" className="gap-y-2.5">
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                          {renderMemberIdentity(m, true)}
                          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground/70" />
                        </div>
                        <div className="basis-full">{renderMemberRoles(m)}</div>
                        <dl className="grid basis-full grid-cols-3 gap-2 text-xs">
                          <div className="min-w-0">
                            <dt className="text-2xs text-muted-foreground">项目（总 / 在编）</dt>
                            <dd className="font-semibold text-foreground tabular-nums">
                              {m.projects_owned}
                              <span className="font-normal text-muted-foreground"> / {m.projects_active}</span>
                            </dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="text-2xs text-muted-foreground">产出字数</dt>
                            <dd className="font-semibold text-foreground tabular-nums">{formatWords(m.words_total)}</dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="text-2xs text-muted-foreground">Token / 费用</dt>
                            <dd className="font-semibold text-foreground tabular-nums">
                              {formatCompactNumber(m.tokens_total)}
                              <span className={cn('ml-1 text-2xs font-normal', m.cost != null ? 'text-teal' : 'text-muted-foreground')}>
                                {formatCost(m.cost, '—')}
                              </span>
                            </dd>
                          </div>
                        </dl>
                        <ItemActions className="basis-full justify-between border-t border-muted pt-2 text-xs text-muted-foreground">
                          {m.online_sessions > 0 ? (
                            <Badge variant="success">
                              <BadgeDot />
                              在线 ({m.online_sessions})
                            </Badge>
                          ) : (
                            <span>离线</span>
                          )}
                          <span title={formatDateTime(m.last_active_at || m.last_login_at)}>
                            最近活跃 {formatRelativeTime(m.last_active_at || m.last_login_at)}
                          </span>
                        </ItemActions>
                      </Item>
                    ))}
                  </ItemGroup>
                )
              ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-43.75">成员</TableHead>
                    <TableHead>角色与登录方式</TableHead>
                    <TableHead className="text-right">项目（总 / 在编）</TableHead>
                    <TableHead className="text-right">产出总字数</TableHead>
                    <TableHead className="text-right">Token / 参考费用</TableHead>
                    <TableHead className="text-center">在线状态</TableHead>
                    <TableHead>最近活跃</TableHead>
                    <TableHead stickyEnd className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {membersLoading && members.length === 0 ? (
                    <TableEmpty colSpan={8} className="p-12 text-center">
                      <Spinner aria-hidden="true" className="mx-auto my-0 size-5 text-primary" />
                    </TableEmpty>
                  ) : members.length === 0 ? (
                    <TableEmpty colSpan={8} className="p-10 text-center text-muted-foreground">
                      暂无符合条件的成员记录
                    </TableEmpty>
                  ) : (
                    members.map((m) => {
                      return (
                        <TableRow
                            className="cursor-pointer"
                          key={m.user_id}
                          onClick={() => void handleOpenMemberDrawer(m)}
                        >
                          <TableCell>
                            {renderMemberIdentity(m)}
                          </TableCell>

                          <TableCell>
                            {renderMemberRoles(m)}
                          </TableCell>

                          <TableCell className="whitespace-nowrap text-right tabular-nums">
                            <span className="font-semibold">{m.projects_owned}</span>
                            <span className="text-xs text-muted-foreground"> / {m.projects_active} 在编</span>
                          </TableCell>

                          <TableCell className="whitespace-nowrap text-right tabular-nums">
                            <div className="font-medium">{formatWords(m.words_total)}</div>
                            <div className="text-2xs text-muted-foreground">
                              {formatExactNumber(m.chapters_generated)} 章
                            </div>
                          </TableCell>

                          <TableCell className="whitespace-nowrap text-right tabular-nums">
                            <div className="font-semibold">{formatCompactNumber(m.tokens_total)}</div>
                            <div className={cn('text-2xs', m.cost != null ? 'text-teal' : 'text-muted-foreground')}>
                              {formatCost(m.cost, '—')}
                            </div>
                          </TableCell>

                          <TableCell className="text-center">
                            {m.online_sessions > 0 ? (
                              <Badge variant="success">
                                <BadgeDot />
                                在线 ({m.online_sessions})
                              </Badge>
                            ) : (
                              <span className="text-xs text-muted-foreground">离线</span>
                            )}
                          </TableCell>

                          <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                            <span title={formatDateTime(m.last_active_at || m.last_login_at)}>
                              {formatRelativeTime(m.last_active_at || m.last_login_at)}
                            </span>
                          </TableCell>

                          <TableCell stickyEnd className="text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                            <Button
                                variant="secondary"
                                size="sm"
                              type="button"
                              onClick={() => void handleOpenMemberDrawer(m)}
                              className="h-6.5 px-2.5 py-0"
                            >
                              <Eye />
                              <span>详情</span>
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
              )}

              <PaginationBar
                page={membersPage}
                totalPages={membersTotalPages}
                onPageChange={setMembersPage}
                disabled={membersLoading}
                summary={`共 ${formatExactNumber(membersTotal)} 名成员`}
              />
            </section>
          </Card>
        )}
      </TabsContent>

      {/* ==================== SEGMENT 2: ONLINE SESSIONS ==================== */}
      <TabsContent value="sessions">
        {subTab === 'sessions' && canManageSessions && authRequired && (
          <Card asChild>
            <section className="gap-3.5 px-4 md:px-5">
              <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5 md:gap-2">
                  <Select value={toSelectValue(sessionUserFilter)} onValueChange={(v) => setSessionUserFilter(fromSelectValue(v))}>
                    <SelectTrigger size="sm" className="w-37.5" aria-label="按成员筛选会话">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>全部成员会话</SelectItem>
                      {members.map((m) => (
                        <SelectItem key={m.user_id} value={m.user_id}>
                          {m.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <div className="inline-flex items-center gap-1.5">
                    <Checkbox
                      id="admin-sessions-online-only"
                      checked={onlineOnly}
                      onCheckedChange={(v) => setOnlineOnly(v === true)}
                    />
                    <Label htmlFor="admin-sessions-online-only" className="cursor-pointer text-xs font-normal">
                      仅显示 15 分钟内活跃
                    </Label>
                  </div>
                </div>

                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void loadSessions()}
                  disabled={sessionsLoading}
                >
                  <RefreshCw className={cn(sessionsLoading && 'animate-spin')} />
                  <span>刷新</span>
                </Button>
              </div>

              {sessionsError && (
                <Alert variant="danger">
                  <AlertDescription>{sessionsError}</AlertDescription>
                </Alert>
              )}

              {/* 手机端每个会话一张卡片，操作带文字；桌面端表格 */}
              {isMobile ? (
                sessionsLoading && sessions.length === 0 ? (
                  <Empty className="py-10">
                    <Spinner aria-hidden="true" className="size-5 text-primary" />
                  </Empty>
                ) : sessions.length === 0 ? (
                  <Empty className="py-10 text-sm text-muted-foreground">当前没有有效登录会话</Empty>
                ) : (
                  <ItemGroup>
                    {sessions.map((s) => (
                      <Item key={s.session_id} variant="outline" size="sm" className="gap-y-2">
                        <div className="flex min-w-0 basis-full items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-foreground">{s.user_name}</div>
                            <div className="text-2xs text-muted-foreground">{s.email}</div>
                          </div>
                          <div className="flex shrink-0 flex-wrap justify-end gap-1">
                            {s.is_online ? <Badge variant="success">在线</Badge> : <Badge variant="neutral">空闲</Badge>}
                            {s.is_current && <Badge variant="primary">当前会话</Badge>}
                          </div>
                        </div>
                        <dl className="grid basis-full grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                          <dt className="text-muted-foreground">认证方式</dt>
                          <dd>
                            <Badge variant={s.auth_method === 'feishu' ? 'success' : 'neutral'}>
                              {s.auth_method === 'feishu' ? '飞书 SSO' : s.auth_method || '密码登录'}
                            </Badge>
                          </dd>
                          <dt className="text-muted-foreground">客户端 IP</dt>
                          <dd className="font-mono">{s.client_ip || '—'}</dd>
                          <dt className="text-muted-foreground">设备终端</dt>
                          <dd className="min-w-0">
                            <div className="font-medium">{s.device || '未知终端'}</div>
                            {s.user_agent && (
                              <div className="truncate text-2xs text-muted-foreground" title={s.user_agent}>
                                {s.user_agent}
                              </div>
                            )}
                          </dd>
                          <dt className="text-muted-foreground">最近活跃</dt>
                          <dd>
                            {formatRelativeTime(s.last_seen_at)}
                            <span className="text-muted-foreground"> · 登录 {formatDateTime(s.created_at, true)}</span>
                          </dd>
                        </dl>
                        <ItemActions className="basis-full justify-end border-t border-muted pt-2">
                          {renderSessionActions(s)}
                        </ItemActions>
                      </Item>
                    ))}
                  </ItemGroup>
                )
              ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>成员</TableHead>
                    <TableHead>认证方式</TableHead>
                    <TableHead>客户端 IP</TableHead>
                    <TableHead>设备终端</TableHead>
                    <TableHead>登录与最近活跃</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead stickyEnd className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sessionsLoading && sessions.length === 0 ? (
                    <TableEmpty colSpan={7} className="p-10 text-center">
                      <Spinner aria-hidden="true" className="mx-auto my-0 size-5 text-primary" />
                    </TableEmpty>
                  ) : sessions.length === 0 ? (
                    <TableEmpty colSpan={7} className="p-10 text-center text-muted-foreground">
                      当前没有有效登录会话
                    </TableEmpty>
                  ) : (
                    sessions.map((s) => (
                      <TableRow key={s.session_id}>
                        <TableCell>
                          <div className="font-semibold text-foreground">{s.user_name}</div>
                          <div className="text-2xs text-muted-foreground">{s.email}</div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={s.auth_method === 'feishu' ? 'success' : 'neutral'}>
                            {s.auth_method === 'feishu' ? '飞书 SSO' : s.auth_method || '密码登录'}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {s.client_ip || '—'}
                        </TableCell>
                        <TableCell className="max-w-55">
                          <div className="text-xs font-medium">{s.device || '未知终端'}</div>
                          {s.user_agent && (
                            <div
                                className="truncate text-2xs text-muted-foreground"
                              title={s.user_agent}
                            >
                              {s.user_agent}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          <div>活跃：{formatRelativeTime(s.last_seen_at)}</div>
                          <div className="text-2xs text-muted-foreground">
                            登录：{formatDateTime(s.created_at, true)}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap gap-1">
                            {s.is_online ? (
                              <Badge variant="success">在线</Badge>
                            ) : (
                              <Badge variant="neutral">空闲</Badge>
                            )}
                            {s.is_current && <Badge variant="primary">当前会话</Badge>}
                          </div>
                        </TableCell>
                        <TableCell stickyEnd className="text-right whitespace-nowrap">
                          {renderSessionActions(s)}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              )}
            </section>
          </Card>
        )}
      </TabsContent>

      {/* ==================== SEGMENT 3: AUDIT LOGS ==================== */}
      <TabsContent value="audit">
        {subTab === 'audit' && canReadAudit && (
          <Card asChild>
            <section className="gap-3.5 px-4 md:px-5">
              {/* 筛选条：手机端搜索框与刷新按钮占首行，两个下拉一行，起止日期一行；桌面端单行排列、刷新靠右 */}
              <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-center">
                <Select
                  value={toSelectValue(auditCategory)}
                  onValueChange={(v) => {
                    setAuditCategory(fromSelectValue(v));
                    setAuditPage(1);
                  }}
                >
                  <SelectTrigger size="sm" className="md:w-32.5" aria-label="按分类筛选日志">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_EMPTY_VALUE}>全部分类</SelectItem>
                    {auditCategoryOptions.map((c) => (
                      <SelectItem key={c.key} value={c.key}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select
                  value={toSelectValue(auditResult)}
                  onValueChange={(v) => {
                    setAuditResult(fromSelectValue(v));
                    setAuditPage(1);
                  }}
                >
                  <SelectTrigger size="sm" className="md:w-28.5" aria-label="按结果筛选日志">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_EMPTY_VALUE}>全部结果</SelectItem>
                    <SelectItem value="success">成功</SelectItem>
                    <SelectItem value="failure">失败</SelectItem>
                    <SelectItem value="denied">越权拒绝</SelectItem>
                  </SelectContent>
                </Select>

                <div className="col-span-2 flex gap-2 max-md:-order-1 md:contents">
                  <InputGroup size="sm" className="min-w-0 flex-1 md:w-52.5 md:flex-none">
                    <InputGroupAddon>
                      <Search />
                    </InputGroupAddon>
                    <InputGroupInput
                      type="text"
                      value={auditQuery}
                      onChange={(e) => setAuditQuery(e.target.value)}
                      placeholder="搜索动作 / 对象 / 操作人 / IP..."
                    />
                  </InputGroup>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => void loadAuditLogs()}
                    disabled={auditLoading}
                    className="md:order-last md:ml-auto"
                  >
                    <RefreshCw className={cn(auditLoading && 'animate-spin')} />
                    <span>刷新</span>
                  </Button>
                </div>

                {/* 起止日期作为一个整体换行 */}
                <div className="col-span-2 flex items-center gap-2">
                  <Input
                    size="sm"
                    type="date"
                    value={auditFrom}
                    onChange={(e) => {
                      setAuditFrom(e.target.value);
                      setAuditPage(1);
                    }}
                    className="min-w-0 flex-1 md:w-32.5 md:flex-none"
                    aria-label="日志开始日期"
                  />
                  <span className="shrink-0 text-xs text-muted-foreground">至</span>
                  <Input
                    size="sm"
                    type="date"
                    value={auditTo}
                    onChange={(e) => {
                      setAuditTo(e.target.value);
                      setAuditPage(1);
                    }}
                    className="min-w-0 flex-1 md:w-32.5 md:flex-none"
                    aria-label="日志结束日期"
                  />
                </div>

              </div>

              {auditError && (
                <Alert variant="danger">
                  <AlertCircle />
                  <AlertDescription>{auditError}</AlertDescription>
                </Alert>
              )}

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-8" />
                    <TableHead>时间</TableHead>
                    <TableHead>操作人</TableHead>
                    <TableHead>分类</TableHead>
                    <TableHead>操作动作</TableHead>
                    <TableHead>目标对象</TableHead>
                    <TableHead>结果</TableHead>
                    <TableHead>来源 IP</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {auditLoading && auditItems.length === 0 ? (
                    <TableEmpty colSpan={8} className="p-12 text-center">
                      <Spinner aria-hidden="true" className="mx-auto my-0 size-5 text-primary" />
                    </TableEmpty>
                  ) : auditItems.length === 0 ? (
                    <TableEmpty colSpan={8} className="p-12 text-center text-muted-foreground">
                      <ScrollText className="mx-auto mt-0 mb-2 size-7 text-muted-foreground/50" />
                      <div>当前筛选条件下暂无操作日志</div>
                    </TableEmpty>
                  ) : (
                    auditItems.map((item) => {
                      const isExpanded = expandedAuditId === item.id;
                      const resMeta = AUDIT_RESULT_META[item.result] || {
                        label: item.result || '未知',
                        tone: 'neutral' as const,
                      };
                      return (
                        <Fragment key={item.id}>
                          <TableRow
                              className="cursor-pointer"
                            onClick={() => setExpandedAuditId(isExpanded ? null : item.id)}
                          >
                            <TableCell className="pr-0 text-muted-foreground">
                              <Button
                                  variant="ghost"
                                  size="icon-sm"
                                type="button"
                                aria-expanded={isExpanded}
                                aria-label={isExpanded ? '收起日志详情' : '展开日志详情'}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setExpandedAuditId(isExpanded ? null : item.id);
                                }}
                                className="size-5.5"
                              >
                                {isExpanded ? <ChevronDown /> : <ChevronRight />}
                              </Button>
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                              {formatDateTime(item.created_at)}
                            </TableCell>
                            <TableCell>
                              <div className="font-medium text-foreground">
                                {item.actor_name || '系统 / 匿名'}
                              </div>
                              {item.actor_email && (
                                <div className="text-2xs text-muted-foreground">
                                  {item.actor_email}
                                </div>
                              )}
                            </TableCell>
                            <TableCell>
                              <Badge variant="neutral">
                                {getAuditCategoryLabel(item.category)}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <Tooltip content={item.action}>
                                <span className="text-xs font-medium text-foreground">
                                  {getAuditActionLabel(item.action)}
                                </span>
                              </Tooltip>
                            </TableCell>
                            <TableCell>
                              {item.target_name || item.target_id ? (
                                <div>
                                  <span className="font-medium">{item.target_name || item.target_id}</span>
                                  {item.target_type && (
                                    <span className="ml-1.5 text-2xs text-muted-foreground">
                                      ({item.target_type})
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="text-muted-foreground">—</span>
                              )}
                            </TableCell>
                            <TableCell>
                              <Badge variant={resMeta.tone}>{resMeta.label}</Badge>
                            </TableCell>
                            <TableCell className="font-mono text-xs text-muted-foreground">
                              {item.client_ip || '—'}
                            </TableCell>
                          </TableRow>

                          {isExpanded && (
                            <TableRow>
                              <TableCell className="bg-muted/50 px-5 py-3" colSpan={8}>
                                <div className="flex flex-col gap-2.5">
                                  <div
                                      className="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground"
                                  >
                                    <div className="flex flex-wrap gap-3.5">
                                      <span>日志 ID：<code>{item.id}</code></span>
                                      {item.target_id && <span>目标 ID：<code>{item.target_id}</code></span>}
                                    </div>
                                    <Button
                                        variant="secondary"
                                        size="sm"
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleCopyAuditJson(item.id, item.detail);
                                      }}
                                      className="h-6 px-2 py-0"
                                    >
                                      {copiedAuditId === item.id ? (
                                        <Check className="text-success" />
                                      ) : (
                                        <Copy />
                                      )}
                                      <span>{copiedAuditId === item.id ? '已复制' : '复制详情 JSON'}</span>
                                    </Button>
                                  </div>

                                  {item.user_agent && (
                                    <div className="text-2xs break-all text-muted-foreground">
                                      User-Agent：{item.user_agent}
                                    </div>
                                  )}

                                  <pre
                                      className="m-0 max-h-60 overflow-x-auto rounded-md border bg-card px-3 py-2.5 font-mono text-xs leading-normal text-foreground"
                                  >
                                    {JSON.stringify(item.detail ?? {}, null, 2)}
                                  </pre>
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                </TableBody>
              </Table>

              <PaginationBar
                page={auditPage}
                totalPages={auditTotalPages}
                onPageChange={setAuditPage}
                disabled={auditLoading}
                summary={`共 ${formatExactNumber(auditTotal)} 条操作日志`}
              />
            </section>
          </Card>
        )}
      </TabsContent>

      {/* ==================== RIGHT SLIDE-OVER: MEMBER DETAIL DRAWER ==================== */}
      <Sheet
        open={Boolean(detailUser)}
        onOpenChange={(next) => {
          if (!next) closeMemberDrawer();
        }}
      >
        <SheetContent side="right" size="default">
          <SheetHeader>
            <SheetTitle>{detailUser ? `成员产出画像 · ${detailUser.name}` : '成员画像'}</SheetTitle>
            <SheetDescription>{detailUser ? `${detailUser.email} · 近 ${memberRangeDays} 天统计` : null}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            {detailLoading ? (
              <Empty className="px-4 py-12">
                <Spinner className="size-6 text-primary" />
              </Empty>
            ) : detailError ? (
              <Alert variant="danger">
                <AlertDescription>{detailError}</AlertDescription>
              </Alert>
            ) : detailUser ? (
              <div className="flex flex-col gap-5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  <KpiCard
                    tone="primary"
                    label="负责项目 / 章节"
                    size="sm"
                    value={`${detailUser.projects_owned} 项目`}
                    meta={`已编写 ${formatExactNumber(detailUser.chapters_generated)} 章`}
                  />
                  <KpiCard
                    tone="success"
                    label="产出总字数"
                    size="sm"
                    value={formatWords(detailUser.words_total)}
                    meta={`在编项目 ${detailUser.projects_active} 个`}
                  />
                  <KpiCard
                    tone="warning"
                    label="Token 与参考费用"
                    size="sm"
                    value={formatCompactNumber(detailUser.tokens_total)}
                    meta={`${detailUser.cost != null ? formatCost(detailUser.cost) : '未配置单价'} · ${formatExactNumber(detailUser.llm_calls)} 次`}
                  />
                </div>

                <div
                  className="rounded-md border bg-muted/50 px-3.5 py-3"
                >
                  <div className="mb-1.5 text-xs font-semibold text-foreground">
                    近期每日 Token 消耗走势
                  </div>
                  <MiniSparkline values={detailTrend.map((d) => d.tokens || 0)} />
                </div>

                <div>
                  <h4 className="m-0 inline-flex items-center gap-2 leading-snug font-semibold text-foreground mb-2 text-sm">
                    按业务环节消耗拆解
                  </h4>
                  <HorizontalShareBars
                    emptyText="该成员在当前周期暂无分环节用量"
                    items={(detailData?.usage_by_scene || []).map((s) => {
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
                </div>

                <div>
                  <h4 className="m-0 inline-flex items-center gap-2 leading-snug font-semibold text-foreground mb-2 text-sm">
                    近期负责项目（{(detailData?.recent_projects || []).length}）
                  </h4>
                  {(detailData?.recent_projects || []).length === 0 ? (
                    <div className="text-xs text-muted-foreground">暂无关联项目</div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {(detailData?.recent_projects || []).slice(0, 8).map((rp) => {
                        const st = getProjectStatusMeta(rp.status);
                        return (
                          <div
                            className="flex items-center justify-between gap-2.5 rounded-md border bg-muted/50 px-3 py-2 text-xs"
                            key={rp.id}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span
                                className="truncate font-medium"
                                title={rp.name}
                              >
                                {rp.name}
                              </span>
                              <Badge variant={st.tone} className="h-4.75 text-2xs">
                                {st.label}
                              </Badge>
                            </div>
                            <span className="whitespace-nowrap shrink-0 text-xs text-muted-foreground">
                              {formatWords(rp.words_total)}
                              {rp.cost != null ? ` · ${formatCost(rp.cost)}` : ''}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </SheetBody>

          {drawerFeedback && (
            <SheetNotice>
              <AdminFeedbackCallout feedback={drawerFeedback} onClose={() => setDrawerFeedback(null)} />
            </SheetNotice>
          )}

          <SheetFooter>
            <div className="min-w-0">
              {detailUser && canManageSessions && authRequired && (
                confirmRevokeKey === `drawer:${detailUser.user_id}` ? (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                    <span className="text-xs font-medium text-destructive">
                      确认强制下线该成员的全部会话？
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="danger"
                      size="sm"
                      type="button"
                      disabled={Boolean(revokingId)}
                      onClick={() => void handleRevokeAllUserSessions(detailUser.user_id, detailUser.name, true)}
                    >
                      <span>{revokingId === `all:${detailUser.user_id}` ? '处理中...' : '确认下线'}</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={Boolean(revokingId)}
                      onClick={() => setConfirmRevokeKey(null)}
                    >
                      取消
                    </Button>
                    </div>
                  </div>
                ) : (
                  <Button
                    variant="danger"
                    size="sm"
                    type="button"
                    disabled={Boolean(revokingId)}
                    onClick={() => setConfirmRevokeKey(`drawer:${detailUser.user_id}`)}
                  >
                    <LogOut />
                    <span>强制下线全部会话</span>
                  </Button>
                )
              )}
            </div>
            <Button variant="secondary" size="sm" type="button" onClick={closeMemberDrawer} className="ml-auto">
              关闭
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </Tabs>
  );
}
