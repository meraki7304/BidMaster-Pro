import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_CODES,
  ADMIN_PERMISSION_META,
  MEMBER_DEFAULT_PERMISSIONS,
  PERMISSION_CATEGORY_META,
  SYSTEM_ROLES,
  SYSTEM_ROLE_META,
  canAccessAdminConsole,
  getPermissionCategoryMeta,
  getRoleDisplayLabel,
  getVisibleAdminTabs,
  hasAnyPermission,
  hasPermission,
  resolveAdminTab,
} from '../renderer/src/utils/permissions';
import {
  countInProgressProjects,
  formatCompactNumber,
  formatCost,
  formatDeadlineCountdown,
  formatWords,
  getAuditCategoryLabel,
  getProjectStatusMeta,
  getRiskLevelMeta,
  getSceneLabel,
} from '../renderer/src/components/admin/adminFormatters';

describe('Admin Console v2 细粒度权限判定（7 码 + 2 组隐含）', () => {
  it('精简为 7 个核心 admin.* 权限码，彻底移除配额与资源巡检废弃码', () => {
    assert.strictEqual(ADMIN_PERMISSION_CODES.length, 7);
    const expected = [
      'admin.console.view',
      'admin.projects.read',
      'admin.projects.manage',
      'admin.usage.read',
      'admin.members.read',
      'admin.sessions.manage',
      'admin.audit.read',
    ];
    for (const code of expected) {
      assert.ok(ADMIN_PERMISSION_CODES.includes(code as (typeof ADMIN_PERMISSION_CODES)[number]));
      const meta = ADMIN_PERMISSION_META[code as keyof typeof ADMIN_PERMISSION_META];
      assert.ok(meta && meta.name.length > 0 && meta.description.length > 0);
    }
    assert.strictEqual(ADMIN_PERMISSION_CODES.includes('admin.quota.manage' as never), false);
    assert.strictEqual(ADMIN_PERMISSION_CODES.includes('admin.resources.read' as never), false);
    assert.strictEqual(ADMIN_PERMISSION_CODES.includes('admin.resources.manage' as never), false);
    assert.strictEqual(getPermissionCategoryMeta('admin').label, '管理中心');

    // 精简后的 7 个有效权限分类：彻底移除 interpret / generate / check 冗余分类
    const categoryKeys = Object.keys(PERMISSION_CATEGORY_META);
    assert.deepStrictEqual(
      categoryKeys.sort(),
      ['admin', 'company', 'format', 'knowledge', 'news', 'project', 'settings'],
    );
    assert.strictEqual('interpret' in PERMISSION_CATEGORY_META, false);
    assert.strictEqual('generate' in PERMISSION_CATEGORY_META, false);
    assert.strictEqual('check' in PERMISSION_CATEGORY_META, false);

    // 双角色元数据与展示文案
    assert.strictEqual(SYSTEM_ROLES.ADMIN, 'admin');
    assert.strictEqual(SYSTEM_ROLES.MEMBER, 'member');
    assert.strictEqual(SYSTEM_ROLE_META.admin.display_name, '管理员');
    assert.strictEqual(SYSTEM_ROLE_META.member.display_name, '普通成员');
    assert.strictEqual(getRoleDisplayLabel('admin'), '管理员');
    assert.strictEqual(getRoleDisplayLabel('member'), '普通成员');
    assert.strictEqual(getRoleDisplayLabel(''), '普通成员');
  });

  it('免登录单机模式（authRequired=false）全放行并返回全部 4 个核心板块', () => {
    assert.strictEqual(hasPermission(null, ADMIN_PERMISSIONS.AUDIT_READ, false), true);
    assert.strictEqual(hasPermission({ role: 'member', permissions: [] }, ADMIN_PERMISSIONS.USAGE_READ, false), true);
    assert.strictEqual(canAccessAdminConsole(null, false), true);
    assert.deepStrictEqual(
      getVisibleAdminTabs(null, false).map((t) => t.key),
      ['overview', 'projects', 'usage', 'members'],
    );
    assert.strictEqual(resolveAdminTab(null, null, false), 'overview');
    assert.strictEqual(resolveAdminTab('usage', null, false), 'usage');
  });

  it('仅保留 2 组权限隐含关系（projects.manage→read、sessions.manage→members.read）且无反向越权', () => {
    const projManager = { role: 'member', permissions: [ADMIN_PERMISSIONS.PROJECTS_MANAGE] };
    assert.strictEqual(hasPermission(projManager, ADMIN_PERMISSIONS.PROJECTS_READ, true), true);
    const projReader = { role: 'member', permissions: [ADMIN_PERMISSIONS.PROJECTS_READ] };
    assert.strictEqual(hasPermission(projReader, ADMIN_PERMISSIONS.PROJECTS_MANAGE, true), false);

    const sessionManager = { role: 'member', permissions: [ADMIN_PERMISSIONS.SESSIONS_MANAGE] };
    assert.strictEqual(hasPermission(sessionManager, ADMIN_PERMISSIONS.MEMBERS_READ, true), true);
    const memberReader = { role: 'member', permissions: [ADMIN_PERMISSIONS.MEMBERS_READ] };
    assert.strictEqual(hasPermission(memberReader, ADMIN_PERMISSIONS.SESSIONS_MANAGE, true), false);
  });

  it('未刷新缓存兼容 admin 角色兜底，已下发非空权限数组时严格按 RBAC 校验', () => {
    assert.strictEqual(hasPermission({ role: 'admin' }, ADMIN_PERMISSIONS.CONSOLE_VIEW, true), true);
    assert.strictEqual(hasPermission({ role: 'admin', permissions: [] }, 'company.sensitive', true), true);
    assert.strictEqual(
      hasPermission({ role: 'member', roles: [{ name: 'admin' }], permissions: [] }, ADMIN_PERMISSIONS.AUDIT_READ, true),
      true,
    );
    assert.strictEqual(hasPermission({ role: 'member', permissions: [] }, ADMIN_PERMISSIONS.CONSOLE_VIEW, true), false);
    assert.strictEqual(hasPermission(null, ADMIN_PERMISSIONS.CONSOLE_VIEW, true), false);
    assert.strictEqual(
      hasPermission({ role: 'admin', permissions: ['project.create'] }, ADMIN_PERMISSIONS.AUDIT_READ, true),
      false,
    );
    assert.strictEqual(
      hasPermission({ role: 'member', permissions: ['*'] }, ADMIN_PERMISSIONS.AUDIT_READ, true),
      true,
    );
  });

  it('hasAnyPermission 正确处理空列表与多码命中', () => {
    const user = { role: 'member', permissions: [ADMIN_PERMISSIONS.AUDIT_READ] };
    assert.strictEqual(hasAnyPermission(user, [], true), false);
    assert.strictEqual(
      hasAnyPermission(user, [ADMIN_PERMISSIONS.USAGE_READ, ADMIN_PERMISSIONS.AUDIT_READ], true),
      true,
    );
    assert.strictEqual(
      hasAnyPermission(user, [ADMIN_PERMISSIONS.USAGE_READ, ADMIN_PERMISSIONS.PROJECTS_READ], true),
      false,
    );
  });
});

describe('Admin Console v2 四大核心板块动态可见性与默认激活', () => {
  it('管理员可见全部 4 个板块，默认进入 overview', () => {
    const superAdmin = { role: 'admin', permissions: [...ADMIN_PERMISSION_CODES] };
    assert.strictEqual(canAccessAdminConsole(superAdmin, true), true);
    assert.deepStrictEqual(
      getVisibleAdminTabs(superAdmin, true).map((t) => t.key),
      ['overview', 'projects', 'usage', 'members'],
    );
    assert.strictEqual(resolveAdminTab(undefined, superAdmin, true), 'overview');
  });

  it('被额外授予部分管理权限的普通成员仅可见对应板块，越权访问 usage 自动回落', () => {
    const delegatedMember = {
      role: 'member',
      permissions: [
        ...MEMBER_DEFAULT_PERMISSIONS,
        ADMIN_PERMISSIONS.CONSOLE_VIEW,
        ADMIN_PERMISSIONS.PROJECTS_READ,
        ADMIN_PERMISSIONS.MEMBERS_READ,
      ],
    };
    assert.strictEqual(canAccessAdminConsole(delegatedMember, true), true);
    assert.deepStrictEqual(
      getVisibleAdminTabs(delegatedMember, true).map((t) => t.key),
      ['overview', 'projects', 'members'],
    );
    assert.strictEqual(resolveAdminTab('usage', delegatedMember, true), 'overview');
    assert.strictEqual(resolveAdminTab('projects', delegatedMember, true), 'projects');
  });

  it('仅有单一管理权限的成员可进入管理中心并自动激活对应板块', () => {
    const auditor = { role: 'member', permissions: [ADMIN_PERMISSIONS.AUDIT_READ] };
    assert.strictEqual(canAccessAdminConsole(auditor, true), true);
    assert.deepStrictEqual(
      getVisibleAdminTabs(auditor, true).map((t) => t.key),
      ['members'],
    );
    assert.strictEqual(resolveAdminTab(null, auditor, true), 'members');

    const finance = { role: 'member', permissions: [ADMIN_PERMISSIONS.USAGE_READ] };
    assert.deepStrictEqual(
      getVisibleAdminTabs(finance, true).map((t) => t.key),
      ['usage'],
    );
    assert.strictEqual(resolveAdminTab('overview', finance, true), 'usage');

    const projMgr = { role: 'member', permissions: [ADMIN_PERMISSIONS.PROJECTS_MANAGE] };
    assert.deepStrictEqual(
      getVisibleAdminTabs(projMgr, true).map((t) => t.key),
      ['projects'],
    );
    assert.strictEqual(resolveAdminTab(undefined, projMgr, true), 'projects');
  });

  it('默认普通成员无管理中心入口且 resolveAdminTab 返回 null', () => {
    const member = {
      role: 'member',
      permissions: [...MEMBER_DEFAULT_PERMISSIONS],
    };
    assert.strictEqual(canAccessAdminConsole(member, true), false);
    assert.deepStrictEqual(getVisibleAdminTabs(member, true), []);
    assert.strictEqual(resolveAdminTab('overview', member, true), null);
  });
});

describe('v2 招投标管理格式化工具与精简架构契约检查', () => {
  it('费用折算、截标倒计时、合规风险等级与项目状态枚举格式化准确', () => {
    assert.strictEqual(formatCost(null), '未定价');
    assert.strictEqual(formatCost(0), '¥0.00');
    assert.strictEqual(formatCost(0.0045), '¥0.0045');
    assert.strictEqual(formatCost(128.5), '¥128.50');
    assert.strictEqual(formatCompactNumber(15600), '1.56 万');
    assert.strictEqual(formatWords(25000), '2.50 万字');
    assert.strictEqual(getSceneLabel('interpret'), '招标解读');
    assert.strictEqual(getRiskLevelMeta('high').label, '高风险');
    assert.strictEqual(getRiskLevelMeta('medium').label, '中风险');
    assert.strictEqual(getRiskLevelMeta('low').label, '低风险');
    assert.strictEqual(getRiskLevelMeta(null).label, '未审查');
    assert.deepStrictEqual(formatDeadlineCountdown(0), { label: '今日截标', tone: 'danger' });
    assert.deepStrictEqual(formatDeadlineCountdown(2), { label: '剩 2 天', tone: 'danger' });
    assert.deepStrictEqual(formatDeadlineCountdown(6), { label: '剩 6 天', tone: 'warning' });
    assert.strictEqual(getProjectStatusMeta('analyzing').label, '分析中');
    assert.strictEqual(getProjectStatusMeta('checking').label, '审查中');
    assert.strictEqual(getProjectStatusMeta('formatting').label, '排版中');
    // 解析成功后后端已推进到 interpreting、AI 解读尚未完成时显示“待解读”；没有 workflow 信息时保持原文案
    assert.strictEqual(
      getProjectStatusMeta('interpreting', { has_parsed_doc: true, interpret_completed: false }).label,
      '待解读',
    );
    // 解读已完成但状态仍停在 interpreting 时显示“已解读”，与主界面 getProjectDisplayStatus 一致
    assert.strictEqual(
      getProjectStatusMeta('interpreting', { has_parsed_doc: true, interpret_completed: true }).label,
      '已解读',
    );
    assert.strictEqual(getProjectStatusMeta('interpreting').label, '解读中');
    assert.strictEqual(
      countInProgressProjects({
        created: 1,
        interpreting: 1,
        analyzing: 2,
        outlining: 3,
        generating: 4,
        checking: 5,
        formatting: 6,
        completed: 7,
        archived: 8,
      }),
      21,
    );
    assert.strictEqual(getAuditCategoryLabel('llm'), '模型配置');
    assert.strictEqual(getAuditCategoryLabel('llm_config'), '模型配置');
  });

  it('v2 架构净化契约：工作台无管理入口、顶栏无配额徽标、无离职交接、无遗留旧文件', () => {
    const dashboardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/pages/DashboardPage.tsx'),
      'utf-8',
    );
    assert.strictEqual(dashboardSrc.includes("role === 'admin'"), false);
    assert.strictEqual(dashboardSrc.includes('/admin'), false);
    assert.strictEqual(dashboardSrc.includes('全部用户项目'), false);

    const headerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/components/layout/Header.tsx'),
      'utf-8',
    );
    assert.strictEqual(headerSrc.includes('/admin'), true);
    assert.strictEqual(headerSrc.includes('usageSelfApi'), false);
    assert.strictEqual(headerSrc.includes('QuotaProgressBar'), false);

    const appLayoutSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/components/layout/AppLayout.tsx'),
      'utf-8',
    );
    assert.strictEqual(appLayoutSrc.includes('subscribeQuotaExceeded'), false);

    const apiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/services/api.ts'),
      'utf-8',
    );
    assert.strictEqual(apiSrc.includes('QUOTA_EXCEEDED'), false);
    assert.strictEqual(apiSrc.includes('batch-transfer'), false);
    assert.strictEqual(apiSrc.includes('/admin/resources/'), false);
    assert.strictEqual(apiSrc.includes('/admin/usage/pricing'), true);

    const adminDir = path.resolve(process.cwd(), 'renderer/src/components/admin');
    const adminFiles = fs.readdirSync(adminDir);
    assert.strictEqual(adminFiles.includes('ResourcesPatrolTab.tsx'), false);
    assert.strictEqual(adminFiles.includes('ProjectsGovernanceTab.tsx'), false);
    assert.strictEqual(adminFiles.includes('UsageAndQuotaTab.tsx'), false);
    assert.strictEqual(adminFiles.includes('MembersAndSessionsTab.tsx'), false);
    assert.strictEqual(adminFiles.includes('AuditLogsTab.tsx'), false);
    assert.strictEqual(adminFiles.includes('ProjectsTab.tsx'), true);
    assert.strictEqual(adminFiles.includes('UsageTab.tsx'), true);
    assert.strictEqual(adminFiles.includes('MembersAndLogsTab.tsx'), true);

    const projectsTabSrc = fs.readFileSync(path.join(adminDir, 'ProjectsTab.tsx'), 'utf-8');
    assert.strictEqual(projectsTabSrc.includes('离职'), false);
    assert.strictEqual(projectsTabSrc.includes('getChapterContent'), true);
    assert.strictEqual(projectsTabSrc.includes("value: 'interpreted'"), true);
    assert.strictEqual(projectsTabSrc.includes("value: 'generated'"), true);
    assert.strictEqual(projectsTabSrc.includes('removeProject('), true);

    const membersTabSrc = fs.readFileSync(path.join(adminDir, 'MembersAndLogsTab.tsx'), 'utf-8');
    assert.strictEqual(membersTabSrc.includes('canManageSessions && authRequired'), true);
    assert.strictEqual(membersTabSrc.includes('getAuditActionLabel'), true);
    assert.strictEqual(membersTabSrc.includes('confirmRevokeKey'), true);

    const chartsSrc = fs.readFileSync(path.join(adminDir, 'AdminCharts.tsx'), 'utf-8');
    assert.strictEqual(chartsSrc.includes('QuotaProgressBar'), false);
  });
});
