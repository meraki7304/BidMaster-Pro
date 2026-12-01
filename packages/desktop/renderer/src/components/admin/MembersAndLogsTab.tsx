import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  MonitorSmartphone,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  Shield,
  UserX,
  Users,
  X,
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
import { ADMIN_PERMISSIONS, getRoleDisplayLabel, hasPermission } from '../../utils/permissions';
import AdminDrawer from './AdminDrawer';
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
  'session.revoke_all': '吊销成员全部会话',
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
  'knowledge.create': '新建企业知识库',
  'knowledge.upload': '上传知识库文档',
  'knowledge.delete': '删除知识库或文档',
  'llm.provider.create': '新增模型服务商',
  'llm.provider.update': '更新模型服务商',
  'llm.provider.delete': '删除模型服务商',
  'llm.binding.update': '切换默认 AI 模型',
  'llm.embedding.update': '更新知识库检索模型',
  'llm.agent.update': '更新智能体配置',
  'llm.agent.reset': '重置智能体配置',
  'llm.usage.reset': '清空用量统计',
  'monitor.task.create': '新建资讯监控任务',
  'monitor.task.update': '修改资讯监控任务',
  'monitor.task.toggle': '启停资讯监控任务',
  'monitor.task.delete': '删除资讯监控任务',
  'notice.delete': '删除招投标资讯',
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
  const navigate = useNavigate();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const canReadMembers = hasPermission(user, ADMIN_PERMISSIONS.MEMBERS_READ, authRequired);
  const canManageSessions = hasPermission(user, ADMIN_PERMISSIONS.SESSIONS_MANAGE, authRequired);
  const canReadAudit = hasPermission(user, ADMIN_PERMISSIONS.AUDIT_READ, authRequired);
  const canManageRbac = authRequired && hasPermission(user, 'settings.rbac', authRequired);

  const availableSubTabs = useMemo(() => {
    const list: Array<{ key: MembersLogsSubTab; label: string; icon: React.ReactNode }> = [];
    if (canReadMembers) list.push({ key: 'members', label: '团队成员', icon: <Users size={14} /> });
    if (canManageSessions && authRequired) {
      list.push({ key: 'sessions', label: '在线会话', icon: <MonitorSmartphone size={14} /> });
    }
    if (canReadAudit) list.push({ key: 'audit', label: '操作日志', icon: <ScrollText size={14} /> });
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
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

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

  const handleOpenMemberDrawer = async (m: AdminMemberItem) => {
    setDetailUser(m);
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
      setFeedback({ type: 'success', text: `已下线 ${session.user_name} 的会话（${session.client_ip || session.device || '未知终端'}）` });
      void loadSessions();
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '踢出会话失败') });
    } finally {
      setRevokingId('');
    }
  };

  const handleRevokeAllUserSessions = async (userId: string, userName: string) => {
    if (revokingId) return;
    setConfirmRevokeKey(null);
    setRevokingId(`all:${userId}`);
    setFeedback(null);
    try {
      const res = await adminApi.revokeUserSessions(userId);
      setFeedback({
        type: 'success',
        text: `已吊销 ${userName} 名下 ${res.data?.revoked ?? 0} 条其他活跃会话`,
      });
      void loadSessions();
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '吊销全部会话失败') });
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

  const membersTotalPages = Math.max(1, Math.ceil(membersTotal / 20));
  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / 25));
  const detailTrend = detailData?.daily_trend || detailData?.trend || [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      {/* Top Clean Segment Switcher + Settings Shortcut */}
      <div className="bm-toolbar">
        <div className="bm-segmented bm-scroll-tabs" role="tablist" aria-label="成员与日志子视图">
          {availableSubTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={subTab === t.key}
              onClick={() => setSubTab(t.key)}
              className={`bm-segmented-item${subTab === t.key ? ' is-active' : ''}`}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </div>

        {canManageRbac && (
          <button
            type="button"
            onClick={() => navigate('/settings?tab=rbac')}
            className="bm-btn bm-btn-soft bm-btn-sm"
          >
            <Settings size={13} />
            <span>角色与权限配置</span>
            <ArrowRight size={12} />
          </button>
        )}
      </div>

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

      {/* ==================== SEGMENT 1: TEAM MEMBERS ==================== */}
      {subTab === 'members' && canReadMembers && (
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="bm-toolbar">
            <div className="bm-filter-bar">
              <div className="bm-search-box" style={{ width: '200px' }}>
                <span className="bm-search-icon">
                  <Search size={13} />
                </span>
                <input
                  type="text"
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder="搜索姓名 / 邮箱..."
                  className="bm-input bm-input-sm"
                />
              </div>

              <select
                value={roleFilter}
                onChange={(e) => {
                  setRoleFilter(e.target.value as '' | 'admin' | 'member');
                  setMembersPage(1);
                }}
                className="bm-select bm-select-sm"
                style={{ width: '112px' }}
                aria-label="角色筛选"
              >
                <option value="">全部角色</option>
                <option value="admin">管理员</option>
                <option value="member">普通成员</option>
              </select>

              <select
                value={activeFilter}
                onChange={(e) => {
                  setActiveFilter(e.target.value as typeof activeFilter);
                  setMembersPage(1);
                }}
                className="bm-select bm-select-sm"
                style={{ width: '112px' }}
                aria-label="账号状态筛选"
              >
                <option value="all">全部状态</option>
                <option value="active">仅启用</option>
                <option value="disabled">已停用</option>
              </select>

              <select
                value={memberSort}
                onChange={(e) => {
                  setMemberSort(e.target.value as typeof memberSort);
                  setMembersPage(1);
                }}
                className="bm-select bm-select-sm"
                style={{ width: '132px' }}
                aria-label="排序维度"
              >
                <option value="tokens">按 Token 消耗</option>
                <option value="words">按产出字数</option>
                <option value="projects">按项目数</option>
                <option value="last_active">按最近活跃</option>
              </select>

              <div className="bm-segmented" role="group" aria-label="统计周期">
                {[7, 30, 90].map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setMemberRangeDays(d)}
                    className={`bm-segmented-item${memberRangeDays === d ? ' is-active' : ''}`}
                    style={{ height: '26px', padding: '0 8px', fontSize: '12px' }}
                  >
                    近 {d} 天
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void loadMembers()}
              disabled={membersLoading}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RefreshCw size={13} style={membersLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
              <span>刷新</span>
            </button>
          </div>

          {membersError && <div className="bm-callout bm-callout-danger">{membersError}</div>}

          <div className="bm-table-wrap">
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ minWidth: '175px' }}>成员</th>
                  <th>角色与登录方式</th>
                  <th style={{ textAlign: 'right' }}>项目（总 / 在编）</th>
                  <th style={{ textAlign: 'right' }}>产出总字数</th>
                  <th style={{ textAlign: 'right' }}>Token / 参考费用</th>
                  <th style={{ textAlign: 'center' }}>在线状态</th>
                  <th>最近活跃</th>
                  <th style={{ textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {membersLoading && members.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', padding: '44px' }}>
                      <Loader2 size={20} color="var(--color-primary)" className="animate-spin" style={{ margin: '0 auto' }} />
                    </td>
                  </tr>
                ) : members.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-muted)' }}>
                      暂无符合条件的成员记录
                    </td>
                  </tr>
                ) : (
                  members.map((m) => {
                    const roleList = Array.isArray(m.roles) ? m.roles : [];
                    const providers = Array.isArray(m.auth_providers) ? m.auth_providers : [];
                    const hasPwd = Boolean(m.has_password) || providers.includes('password');
                    const hasFeishu = providers.includes('feishu');

                    return (
                      <tr
                        key={m.user_id}
                        onClick={() => void handleOpenMemberDrawer(m)}
                        style={{ cursor: 'pointer' }}
                      >
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '9px' }}>
                            <span
                              style={{
                                width: '30px',
                                height: '30px',
                                borderRadius: '8px',
                                background: m.is_active ? 'var(--color-primary-light)' : 'var(--color-surface-muted)',
                                color: m.is_active ? 'var(--color-primary)' : 'var(--color-text-muted)',
                                border: `1px solid ${m.is_active ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '12px',
                                fontWeight: 700,
                                overflow: 'hidden',
                                flexShrink: 0,
                              }}
                            >
                              {m.avatar ? (
                                <img src={m.avatar} alt={m.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                              ) : (
                                (m.name || '?').slice(0, 1).toUpperCase()
                              )}
                            </span>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                                <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>{m.name}</span>
                                {!m.is_active && (
                                  <span className="bm-badge bm-badge-danger" style={{ height: '18px', fontSize: '10.5px', padding: '0 5px' }}>
                                    <UserX size={10} /> 已停用
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>{m.email}</div>
                            </div>
                          </div>
                        </td>

                        <td>
                          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' }}>
                            {roleList.length > 0 ? (
                              roleList.map((r, idx) => {
                                const rawName = typeof r === 'string' ? r : r.name || r.display_name;
                                const isAdminRole = String(rawName || '').trim().toLowerCase() === 'admin';
                                const label =
                                  typeof r === 'string'
                                    ? getRoleDisplayLabel(r)
                                    : r.display_name || getRoleDisplayLabel(r.name);
                                return (
                                  <span
                                    key={idx}
                                    className={`bm-badge ${isAdminRole ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                                    style={{ height: '19px', fontSize: '11px' }}
                                  >
                                    {label}
                                  </span>
                                );
                              })
                            ) : (
                              <span
                                className={`bm-badge ${String(m.role || '').toLowerCase() === 'admin' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                                style={{ height: '19px', fontSize: '11px' }}
                              >
                                {getRoleDisplayLabel(m.role)}
                              </span>
                            )}
                            {hasPwd && (
                              <span className="bm-badge bm-badge-neutral" style={{ height: '18px', fontSize: '10.5px' }}>
                                <KeyRound size={10} /> 密码
                              </span>
                            )}
                            {hasFeishu && (
                              <span className="bm-badge bm-badge-success" style={{ height: '18px', fontSize: '10.5px' }}>
                                飞书
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          <span style={{ fontWeight: 600 }}>{m.projects_owned}</span>
                          <span style={{ color: 'var(--color-text-muted)', fontSize: '12px' }}> / {m.projects_active} 在编</span>
                        </td>

                        <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          <div style={{ fontWeight: 500 }}>{formatWords(m.words_total)}</div>
                          <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                            {formatExactNumber(m.chapters_generated)} 章
                          </div>
                        </td>

                        <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                          <div style={{ fontWeight: 600 }}>{formatCompactNumber(m.tokens_total)}</div>
                          <div style={{ fontSize: '11.5px', color: m.cost != null ? '#0f766e' : 'var(--color-text-muted)' }}>
                            {formatCost(m.cost, '—')}
                          </div>
                        </td>

                        <td style={{ textAlign: 'center' }}>
                          {m.online_sessions > 0 ? (
                            <span className="bm-badge bm-badge-success">
                              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'var(--color-success)' }} />
                              在线 ({m.online_sessions})
                            </span>
                          ) : (
                            <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>离线</span>
                          )}
                        </td>

                        <td className="whitespace-nowrap" style={{ fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                          <span title={formatDateTime(m.last_active_at || m.last_login_at)}>
                            {formatRelativeTime(m.last_active_at || m.last_login_at)}
                          </span>
                        </td>

                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }} onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => void handleOpenMemberDrawer(m)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: '26px', padding: '0 9px' }}
                          >
                            <Eye size={12} />
                            <span>详情</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
            <span>
              共 {formatExactNumber(membersTotal)} 名成员 · 第 {membersPage} / {membersTotalPages} 页
            </span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                disabled={membersPage <= 1 || membersLoading}
                onClick={() => setMembersPage((p) => Math.max(1, p - 1))}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                上一页
              </button>
              <button
                type="button"
                disabled={membersPage >= membersTotalPages || membersLoading}
                onClick={() => setMembersPage((p) => Math.min(membersTotalPages, p + 1))}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                下一页
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ==================== SEGMENT 2: ONLINE SESSIONS ==================== */}
      {subTab === 'sessions' && canManageSessions && authRequired && (
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {!authRequired ? (
            <div className="bm-callout bm-callout-info" style={{ alignItems: 'center', padding: '14px 16px' }}>
              <Laptop size={18} style={{ flexShrink: 0 }} />
              <div className="flex-1 leading-relaxed">
                <div style={{ fontWeight: 600 }}>当前为单机免登录模式</div>
                <div style={{ fontSize: '12.5px', marginTop: '2px' }}>
                  单机模式不签发远程登录会话令牌。部署为 PostgreSQL 团队服务端后，此处可查看所有在线设备并踢出异常会话。
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="bm-toolbar">
                <div className="bm-filter-bar">
                  <select
                    value={sessionUserFilter}
                    onChange={(e) => setSessionUserFilter(e.target.value)}
                    className="bm-select bm-select-sm"
                    style={{ width: '150px' }}
                    aria-label="按成员筛选会话"
                  >
                    <option value="">全部成员会话</option>
                    {members.map((m) => (
                      <option key={m.user_id} value={m.user_id}>
                        {m.name}
                      </option>
                    ))}
                  </select>

                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer', color: 'var(--color-text-body)' }}>
                    <input
                      type="checkbox"
                      checked={onlineOnly}
                      onChange={(e) => setOnlineOnly(e.target.checked)}
                      style={{ cursor: 'pointer' }}
                    />
                    <span>仅显示 15 分钟内活跃</span>
                  </label>
                </div>

                <button
                  type="button"
                  onClick={() => void loadSessions()}
                  disabled={sessionsLoading}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <RefreshCw size={13} style={sessionsLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                  <span>刷新</span>
                </button>
              </div>

              {sessionsError && <div className="bm-callout bm-callout-danger">{sessionsError}</div>}

              <div className="bm-table-wrap">
                <table className="bm-table">
                  <thead>
                    <tr>
                      <th>成员</th>
                      <th>认证方式</th>
                      <th>客户端 IP</th>
                      <th>设备终端</th>
                      <th>登录与最近活跃</th>
                      <th>状态</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessionsLoading && sessions.length === 0 ? (
                      <tr>
                        <td colSpan={7} style={{ textAlign: 'center', padding: '40px' }}>
                          <Loader2 size={18} color="var(--color-primary)" className="animate-spin" style={{ margin: '0 auto' }} />
                        </td>
                      </tr>
                    ) : sessions.length === 0 ? (
                      <tr>
                        <td colSpan={7} style={{ textAlign: 'center', padding: '36px', color: 'var(--color-text-muted)' }}>
                          当前没有有效登录会话
                        </td>
                      </tr>
                    ) : (
                      sessions.map((s) => (
                        <tr key={s.session_id}>
                          <td>
                            <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>{s.user_name}</div>
                            <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>{s.email}</div>
                          </td>
                          <td>
                            <span className={`bm-badge ${s.auth_method === 'feishu' ? 'bm-badge-success' : 'bm-badge-neutral'}`}>
                              {s.auth_method === 'feishu' ? '飞书 SSO' : s.auth_method || '密码登录'}
                            </span>
                          </td>
                          <td style={{ fontFamily: 'var(--font-mono)', fontSize: '12px' }}>
                            {s.client_ip || '—'}
                          </td>
                          <td style={{ maxWidth: '220px' }}>
                            <div style={{ fontSize: '12.5px', fontWeight: 500 }}>{s.device || '未知终端'}</div>
                            {s.user_agent && (
                              <div
                                style={{
                                  fontSize: '11px',
                                  color: 'var(--color-text-muted)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={s.user_agent}
                              >
                                {s.user_agent}
                              </div>
                            )}
                          </td>
                          <td className="whitespace-nowrap" style={{ fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                            <div>活跃：{formatRelativeTime(s.last_seen_at)}</div>
                            <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                              登录：{formatDateTime(s.created_at, true)}
                            </div>
                          </td>
                          <td>
                            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                              {s.is_online ? (
                                <span className="bm-badge bm-badge-success">在线</span>
                              ) : (
                                <span className="bm-badge bm-badge-neutral">空闲</span>
                              )}
                              {s.is_current && <span className="bm-badge bm-badge-primary">当前会话</span>}
                            </div>
                          </td>
                          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                              {confirmRevokeKey === `one:${s.session_id}` ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={Boolean(revokingId)}
                                    onClick={() => void handleRevokeSession(s)}
                                    className="bm-btn bm-btn-danger bm-btn-sm"
                                  >
                                    <span>{revokingId === s.session_id ? '处理中...' : '确认踢出'}</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={Boolean(revokingId)}
                                    onClick={() => setConfirmRevokeKey(null)}
                                    className="bm-btn bm-btn-secondary bm-btn-sm"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : confirmRevokeKey === `all:${s.session_id}` ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={Boolean(revokingId)}
                                    onClick={() => void handleRevokeAllUserSessions(s.user_id, s.user_name)}
                                    className="bm-btn bm-btn-danger bm-btn-sm"
                                  >
                                    <span>{revokingId === `all:${s.user_id}` ? '处理中...' : '确认全部下线'}</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={Boolean(revokingId)}
                                    onClick={() => setConfirmRevokeKey(null)}
                                    className="bm-btn bm-btn-secondary bm-btn-sm"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={s.is_current || Boolean(revokingId)}
                                    title={s.is_current ? '当前会话请通过右上角退出登录' : '踢出该条会话'}
                                    onClick={() => setConfirmRevokeKey(`one:${s.session_id}`)}
                                    className="bm-btn bm-btn-danger bm-btn-sm"
                                  >
                                    <LogOut size={12} />
                                    <span>{revokingId === s.session_id ? '处理中...' : '踢出'}</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={Boolean(revokingId)}
                                    title="吊销该成员全部其他活跃会话"
                                    onClick={() => setConfirmRevokeKey(`all:${s.session_id}`)}
                                    className="bm-btn bm-btn-secondary bm-btn-sm"
                                  >
                                    <Shield size={12} />
                                    <span>吊销全部</span>
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      )}

      {/* ==================== SEGMENT 3: AUDIT LOGS ==================== */}
      {subTab === 'audit' && canReadAudit && (
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="bm-toolbar">
            <div className="bm-filter-bar">
              <select
                value={auditCategory}
                onChange={(e) => {
                  setAuditCategory(e.target.value);
                  setAuditPage(1);
                }}
                className="bm-select bm-select-sm"
                style={{ width: '130px' }}
                aria-label="按分类筛选日志"
              >
                <option value="">全部分类</option>
                {auditCategoryOptions.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.label}
                  </option>
                ))}
              </select>

              <select
                value={auditResult}
                onChange={(e) => {
                  setAuditResult(e.target.value);
                  setAuditPage(1);
                }}
                className="bm-select bm-select-sm"
                style={{ width: '114px' }}
                aria-label="按结果筛选日志"
              >
                <option value="">全部结果</option>
                <option value="success">成功</option>
                <option value="failure">失败</option>
                <option value="denied">越权拒绝</option>
              </select>

              <div className="bm-search-box" style={{ width: '210px' }}>
                <span className="bm-search-icon">
                  <Search size={13} />
                </span>
                <input
                  type="text"
                  value={auditQuery}
                  onChange={(e) => setAuditQuery(e.target.value)}
                  placeholder="搜索动作 / 对象 / 操作人 / IP..."
                  className="bm-input bm-input-sm"
                />
              </div>

              <input
                type="date"
                value={auditFrom}
                onChange={(e) => {
                  setAuditFrom(e.target.value);
                  setAuditPage(1);
                }}
                className="bm-input bm-input-sm"
                style={{ width: '130px' }}
                aria-label="日志开始日期"
              />
              <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>至</span>
              <input
                type="date"
                value={auditTo}
                onChange={(e) => {
                  setAuditTo(e.target.value);
                  setAuditPage(1);
                }}
                className="bm-input bm-input-sm"
                style={{ width: '130px' }}
                aria-label="日志结束日期"
              />
            </div>

            <button
              type="button"
              onClick={() => void loadAuditLogs()}
              disabled={auditLoading}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RefreshCw size={13} style={auditLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
              <span>刷新</span>
            </button>
          </div>

          {auditError && (
            <div className="bm-callout bm-callout-danger">
              <AlertCircle size={15} />
              <span>{auditError}</span>
            </div>
          )}

          <div className="bm-table-wrap">
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ width: '32px' }} />
                  <th>时间</th>
                  <th>操作人</th>
                  <th>分类</th>
                  <th>操作动作</th>
                  <th>目标对象</th>
                  <th>结果</th>
                  <th>来源 IP</th>
                </tr>
              </thead>
              <tbody>
                {auditLoading && auditItems.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', padding: '44px' }}>
                      <Loader2 size={20} color="var(--color-primary)" className="animate-spin" style={{ margin: '0 auto' }} />
                    </td>
                  </tr>
                ) : auditItems.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', padding: '44px', color: 'var(--color-text-muted)' }}>
                      <ScrollText size={26} color="var(--color-border-strong)" style={{ margin: '0 auto 8px' }} />
                      <div>当前筛选条件下暂无操作日志</div>
                    </td>
                  </tr>
                ) : (
                  auditItems.map((item) => {
                    const isExpanded = expandedAuditId === item.id;
                    const resMeta = AUDIT_RESULT_META[item.result] || {
                      label: item.result || '未知',
                      tone: 'neutral' as const,
                    };
                    return (
                      <Fragment key={item.id}>
                        <tr
                          onClick={() => setExpandedAuditId(isExpanded ? null : item.id)}
                          style={{ cursor: 'pointer' }}
                        >
                          <td style={{ paddingRight: 0, color: 'var(--color-text-muted)' }}>
                            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                          </td>
                          <td className="whitespace-nowrap" style={{ fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                            {formatDateTime(item.created_at)}
                          </td>
                          <td>
                            <div style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                              {item.actor_name || '系统 / 匿名'}
                            </div>
                            {item.actor_email && (
                              <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                                {item.actor_email}
                              </div>
                            )}
                          </td>
                          <td>
                            <span className="bm-badge bm-badge-neutral">
                              {getAuditCategoryLabel(item.category)}
                            </span>
                          </td>
                          <td>
                            <span
                              title={item.action}
                              style={{
                                fontSize: '12.5px',
                                fontWeight: 500,
                                color: 'var(--color-text)',
                              }}
                            >
                              {getAuditActionLabel(item.action)}
                            </span>
                          </td>
                          <td>
                            {item.target_name || item.target_id ? (
                              <div>
                                <span style={{ fontWeight: 500 }}>{item.target_name || item.target_id}</span>
                                {item.target_type && (
                                  <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginLeft: '6px' }}>
                                    ({item.target_type})
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span style={{ color: 'var(--color-text-muted)' }}>—</span>
                            )}
                          </td>
                          <td>
                            <span className={`bm-badge bm-badge-${resMeta.tone}`}>{resMeta.label}</span>
                          </td>
                          <td style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                            {item.client_ip || '—'}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr>
                            <td colSpan={8} style={{ background: 'var(--color-surface-subtle)', padding: '12px 18px' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: '12px',
                                    flexWrap: 'wrap',
                                    fontSize: '12px',
                                    color: 'var(--color-text-secondary)',
                                  }}
                                >
                                  <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap' }}>
                                    <span>日志 ID：<code>{item.id}</code></span>
                                    {item.target_id && <span>目标 ID：<code>{item.target_id}</code></span>}
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleCopyAuditJson(item.id, item.detail);
                                    }}
                                    className="bm-btn bm-btn-secondary bm-btn-sm"
                                    style={{ height: '24px', padding: '0 8px' }}
                                  >
                                    {copiedAuditId === item.id ? (
                                      <Check size={12} color="var(--color-success)" />
                                    ) : (
                                      <Copy size={12} />
                                    )}
                                    <span>{copiedAuditId === item.id ? '已复制' : '复制详情 JSON'}</span>
                                  </button>
                                </div>

                                {item.user_agent && (
                                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', wordBreak: 'break-all' }}>
                                    User-Agent：{item.user_agent}
                                  </div>
                                )}

                                <pre
                                  style={{
                                    margin: 0,
                                    padding: '10px 12px',
                                    borderRadius: '8px',
                                    border: '1px solid var(--color-border)',
                                    background: 'var(--color-surface)',
                                    fontFamily: 'var(--font-mono)',
                                    fontSize: '12px',
                                    lineHeight: 1.55,
                                    color: 'var(--color-text)',
                                    overflowX: 'auto',
                                    maxHeight: '240px',
                                  }}
                                >
                                  {JSON.stringify(item.detail ?? {}, null, 2)}
                                </pre>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
            <span>
              共 {formatExactNumber(auditTotal)} 条操作日志 · 第 {auditPage} / {auditTotalPages} 页
            </span>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                disabled={auditPage <= 1 || auditLoading}
                onClick={() => setAuditPage((p) => Math.max(1, p - 1))}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                上一页
              </button>
              <button
                type="button"
                disabled={auditPage >= auditTotalPages || auditLoading}
                onClick={() => setAuditPage((p) => Math.min(auditTotalPages, p + 1))}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                下一页
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ==================== RIGHT SLIDE-OVER: MEMBER DETAIL DRAWER ==================== */}
      <AdminDrawer
        open={Boolean(detailUser)}
        title={detailUser ? `成员产出画像 · ${detailUser.name}` : '成员画像'}
        subtitle={detailUser ? `${detailUser.email} · 近 ${memberRangeDays} 天统计` : undefined}
        width="640px"
        onClose={() => setDetailUser(null)}
        footer={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
            <div>
              {detailUser && canManageSessions && authRequired && (
                confirmRevokeKey === `drawer:${detailUser.user_id}` ? (
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '12px', color: 'var(--color-danger)', fontWeight: 500 }}>
                      确认下线该成员全部活跃会话？
                    </span>
                    <button
                      type="button"
                      disabled={Boolean(revokingId)}
                      onClick={() => void handleRevokeAllUserSessions(detailUser.user_id, detailUser.name)}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                    >
                      <span>{revokingId === `all:${detailUser.user_id}` ? '处理中...' : '确认吊销'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={Boolean(revokingId)}
                      onClick={() => setConfirmRevokeKey(null)}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(revokingId)}
                    onClick={() => setConfirmRevokeKey(`drawer:${detailUser.user_id}`)}
                    className="bm-btn bm-btn-danger bm-btn-sm"
                  >
                    <LogOut size={13} />
                    <span>吊销全部会话</span>
                  </button>
                )
              )}
            </div>
            <button type="button" onClick={() => setDetailUser(null)} className="bm-btn bm-btn-secondary bm-btn-sm">
              关闭
            </button>
          </div>
        }
      >
        {detailLoading ? (
          <div className="bm-empty" style={{ padding: '48px 16px' }}>
            <Loader2 size={22} color="var(--color-primary)" className="animate-spin" />
          </div>
        ) : detailError ? (
          <div className="bm-callout bm-callout-danger">{detailError}</div>
        ) : detailUser ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
            <div className="bm-kpi-grid bm-kpi-grid-3">
              <div className="bm-kpi-card bm-kpi-accent-primary">
                <div className="bm-kpi-label">负责项目 / 章节</div>
                <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
                  {detailUser.projects_owned} 项目
                </div>
                <div className="bm-kpi-meta">已编写 {formatExactNumber(detailUser.chapters_generated)} 章</div>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-success">
                <div className="bm-kpi-label">产出总字数</div>
                <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
                  {formatWords(detailUser.words_total)}
                </div>
                <div className="bm-kpi-meta">在编项目 {detailUser.projects_active} 个</div>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-warning">
                <div className="bm-kpi-label">Token 与参考费用</div>
                <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
                  {formatCompactNumber(detailUser.tokens_total)}
                </div>
                <div className="bm-kpi-meta">
                  {detailUser.cost != null ? formatCost(detailUser.cost) : '未配置单价'} ·{' '}
                  {formatExactNumber(detailUser.llm_calls)} 次
                </div>
              </div>
            </div>

            <div
              style={{
                padding: '12px 14px',
                borderRadius: '9px',
                border: '1px solid var(--color-border)',
                background: 'var(--color-surface-subtle)',
              }}
            >
              <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                近期每日 Token 消耗走势
              </div>
              <MiniSparkline values={detailTrend.map((d) => d.tokens || 0)} />
            </div>

            <div>
              <h4 className="bm-section-title" style={{ fontSize: '13.5px', marginBottom: '8px' }}>
                按业务环节消耗拆解
              </h4>
              <HorizontalShareBars
                emptyText="该成员在当前周期暂无分环节用量"
                items={(detailData?.usage_by_scene || []).map((s) => {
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
            </div>

            <div>
              <h4 className="bm-section-title" style={{ fontSize: '13.5px', marginBottom: '8px' }}>
                近期负责项目（{(detailData?.recent_projects || []).length}）
              </h4>
              {(detailData?.recent_projects || []).length === 0 ? (
                <div style={{ fontSize: '12.5px', color: 'var(--color-text-muted)' }}>暂无关联项目</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {(detailData?.recent_projects || []).slice(0, 8).map((rp) => {
                    const st = getProjectStatusMeta(rp.status);
                    return (
                      <div
                        key={rp.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          padding: '8px 11px',
                          borderRadius: '8px',
                          background: 'var(--color-surface-subtle)',
                          border: '1px solid var(--color-border)',
                          fontSize: '12.5px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 }}>
                          <span
                            style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            title={rp.name}
                          >
                            {rp.name}
                          </span>
                          <span className={`bm-badge bm-badge-${st.tone}`} style={{ height: '19px', fontSize: '11px' }}>
                            {st.label}
                          </span>
                        </div>
                        <span className="whitespace-nowrap" style={{ fontSize: '12px', color: 'var(--color-text-secondary)', flexShrink: 0, whiteSpace: 'nowrap' }}>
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
      </AdminDrawer>
    </div>
  );
}
