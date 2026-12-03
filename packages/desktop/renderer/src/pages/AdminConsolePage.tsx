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
import {
  getVisibleAdminTabs,
  hasPermission,
  resolveAdminTab,
  type AdminConsoleTabKey,
} from '../utils/permissions';
import OverviewTab from '../components/admin/OverviewTab';
import ProjectsTab from '../components/admin/ProjectsTab';
import UsageTab from '../components/admin/UsageTab';
import MembersAndLogsTab from '../components/admin/MembersAndLogsTab';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const TAB_ICONS: Record<AdminConsoleTabKey, React.ReactNode> = {
  overview: <Gauge className="size-3.5" />,
  projects: <FolderKanban className="size-3.5" />,
  usage: <Coins className="size-3.5" />,
  members: <Users className="size-3.5" />,
};

interface PendingCrossTabAction {
  subTab?: string;
  projectId?: string;
}

export default function AdminConsolePage() {
  const navigate = useNavigate();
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
      <PageContainer>
        <Card className="py-0 md:py-0">
          <Empty className="px-6 py-16">
            <EmptyHeader className="max-w-105">
              <EmptyMedia variant="icon" tone="neutral" className="size-12">
                <Lock className="size-6" />
              </EmptyMedia>
              <EmptyTitle role="heading" aria-level={2} className="text-lg font-bold">
                暂无管理中心访问权限
              </EmptyTitle>
              <EmptyDescription>
                当前账号尚未开通管理中心访问权限。如需查看团队项目、AI 用量账单或操作日志，请联系管理员在「平台设置 → 权限管理」中授权。
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="primary" type="button" onClick={() => navigate('/dashboard')}>
                <ArrowLeft />
                <span>返回工作台</span>
              </Button>
            </EmptyContent>
          </Empty>
        </Card>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            <ShieldCheck className="size-5 text-primary" />
            <span>管理中心</span>
          </span>
        }
        actions={
          canManageRbac ? (
            <Button variant="secondary" size="sm" type="button" onClick={() => navigate('/settings?tab=rbac')}>
              <Settings />
              <span>权限管理</span>
            </Button>
          ) : undefined
        }
      />

      {/* 四个板块页签，与 URL ?tab= 同步 */}
      <Tabs
        value={activeTab}
        onValueChange={(value) => handleSelectTab(value as AdminConsoleTabKey)}
        className="gap-3.5 md:gap-5"
      >
        <TabsList aria-label="管理中心板块">
          {visibleTabs.map((tab) => (
            <TabsTrigger key={tab.key} value={tab.key}>
              {TAB_ICONS[tab.key]}
              <span>{tab.label}</span>
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value="overview">
          {activeTab === 'overview' && <OverviewTab onJumpTab={handleSelectTab} />}
        </TabsContent>
        <TabsContent value="projects">
          {activeTab === 'projects' && (
            <ProjectsTab
              initialProjectId={pendingAction.projectId}
              onConsumedInitialAction={clearPendingAction}
            />
          )}
        </TabsContent>
        <TabsContent value="usage">{activeTab === 'usage' && <UsageTab />}</TabsContent>
        <TabsContent value="members">
          {activeTab === 'members' && (
            <MembersAndLogsTab
              initialSubTab={pendingAction.subTab}
              onConsumedInitialAction={clearPendingAction}
            />
          )}
        </TabsContent>
      </Tabs>
    </PageContainer>
  );
}
