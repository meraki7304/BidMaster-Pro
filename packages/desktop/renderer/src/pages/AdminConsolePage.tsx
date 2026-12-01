import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Coins,
  FolderKanban,
  Gauge,
  Lock,
  Settings,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { useAppStore } from '../stores/appStore';
import { useResponsive } from '../hooks/useResponsive';
import {
  getVisibleAdminTabs,
  hasPermission,
  resolveAdminTab,
  type AdminConsoleTabKey,
} from '../utils/permissions';
import Tooltip from '../components/common/Tooltip';
import OverviewTab from '../components/admin/OverviewTab';
import ProjectsTab from '../components/admin/ProjectsTab';
import UsageTab from '../components/admin/UsageTab';
import MembersAndLogsTab from '../components/admin/MembersAndLogsTab';

const TAB_ICONS: Record<AdminConsoleTabKey, React.ReactNode> = {
  overview: <Gauge size={14} />,
  projects: <FolderKanban size={14} />,
  usage: <Coins size={14} />,
  members: <Users size={14} />,
};

interface PendingCrossTabAction {
  subTab?: string;
  projectId?: string;
}

export default function AdminConsolePage() {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const visibleTabs = useMemo(
    () => getVisibleAdminTabs(user, authRequired),
    [user, authRequired],
  );

  const requestedTab = searchParams.get('tab');
  const requestedSub = searchParams.get('sub');
  const resolvedTab = useMemo(
    () => resolveAdminTab(requestedTab, user, authRequired),
    [requestedTab, user, authRequired],
  );

  const [activeTab, setActiveTab] = useState<AdminConsoleTabKey | null>(() => resolvedTab);
  const [pendingAction, setPendingAction] = useState<PendingCrossTabAction>(() => {
    const sub = searchParams.get('sub') || undefined;
    return sub ? { subTab: sub } : {};
  });

  useEffect(() => {
    if (!resolvedTab) {
      setActiveTab(null);
      return;
    }
    setActiveTab((prev) => {
      if (requestedTab && visibleTabs.some((t) => t.key === requestedTab)) {
        return requestedTab as AdminConsoleTabKey;
      }
      if (prev && visibleTabs.some((t) => t.key === prev)) {
        return prev;
      }
      return resolvedTab;
    });
  }, [requestedTab, resolvedTab, visibleTabs]);

  useEffect(() => {
    if (requestedSub) {
      setPendingAction((prev) => (prev.subTab === requestedSub ? prev : { ...prev, subTab: requestedSub }));
    }
  }, [requestedSub, requestedTab]);

  const handleSelectTab = useCallback(
    (tab: AdminConsoleTabKey, opts?: PendingCrossTabAction) => {
      if (!visibleTabs.some((t) => t.key === tab)) return;
      setActiveTab(tab);
      if (opts) {
        setPendingAction(opts);
      }
      const next = new URLSearchParams(searchParams);
      next.set('tab', tab);
      if (opts?.subTab) {
        next.set('sub', opts.subTab);
      } else {
        next.delete('sub');
      }
      setSearchParams(next, { replace: true });
    },
    [visibleTabs, searchParams, setSearchParams],
  );

  const clearPendingAction = useCallback(() => {
    setPendingAction({});
    if (searchParams.has('sub')) {
      const next = new URLSearchParams(searchParams);
      next.delete('sub');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const canManageRbac = authRequired && hasPermission(user, 'settings.rbac', authRequired);

  if (visibleTabs.length === 0 || !activeTab) {
    return (
      <div className="bm-page">
        <div className="bm-card bm-empty" style={{ padding: '64px 24px' }}>
          <div
            style={{
              width: '48px',
              height: '48px',
              borderRadius: '14px',
              background: 'var(--color-surface-muted)',
              color: 'var(--color-text-secondary)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '14px',
            }}
          >
            <Lock size={22} />
          </div>
          <h2 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)', margin: '0 0 6px' }}>
            暂无管理中心访问权限
          </h2>
          <p
            style={{
              fontSize: '13px',
              color: 'var(--color-text-secondary)',
              maxWidth: '420px',
              margin: '0 0 18px',
              lineHeight: 1.6,
            }}
          >
            当前账号尚未开通管理中心访问权限。如需查看团队项目、AI 用量账单或操作日志，请联系管理员在「平台设置 → 角色与权限」中授权。
          </p>
          <button
            type="button"
            onClick={() => navigate('/dashboard')}
            className="bm-btn bm-btn-primary"
          >
            <ArrowLeft size={14} />
            <span>返回工作台</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="bm-page">
      {/* Clean Page Header */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h2 className="bm-page-title" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <ShieldCheck size={20} color="var(--color-primary)" />
              <span>管理中心</span>
            </h2>
            <span className={`bm-badge ${authRequired ? 'bm-badge-primary' : 'bm-badge-success'}`}>
              {authRequired ? '团队管理模式' : '本地单机模式'}
            </span>
          </div>
          <p className="bm-page-subtitle">
            {authRequired
              ? '团队标书项目总览、招标摘要与合规风险透视、AI 费用对账与成员动态'
              : '标书项目总览、招标摘要与合规风险透视、AI 用量与费用对账'}
          </p>
        </div>

        <div className="bm-page-header-actions">
          {canManageRbac && (
            <button
              type="button"
              onClick={() => navigate('/settings?tab=rbac')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <Settings size={13} />
              <span>成员与权限设置</span>
            </button>
          )}
        </div>
      </div>

      {/* 4-Plate Navigation Strip */}
      <div
        className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
        role="tablist"
        aria-label="管理中心板块"
        style={{
          alignSelf: 'flex-start',
          maxWidth: '100%',
          ...(isMobile ? {} : { flexWrap: 'wrap' }),
        }}
      >
        {visibleTabs.map((tab) => {
          const isActive = activeTab === tab.key;
          return (
            <Tooltip key={tab.key} title={tab.label} content={tab.description}>
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => handleSelectTab(tab.key)}
                className={`bm-segmented-item${isActive ? ' is-active' : ''}`}
              >
                {TAB_ICONS[tab.key]}
                <span>{tab.label}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>

      {/* Active Plate */}
      {activeTab === 'overview' && <OverviewTab onJumpTab={handleSelectTab} />}
      {activeTab === 'projects' && (
        <ProjectsTab
          initialProjectId={pendingAction.projectId}
          onConsumedInitialAction={clearPendingAction}
        />
      )}
      {activeTab === 'usage' && <UsageTab />}
      {activeTab === 'members' && (
        <MembersAndLogsTab
          initialSubTab={pendingAction.subTab}
          onConsumedInitialAction={clearPendingAction}
        />
      )}
    </div>
  );
}
