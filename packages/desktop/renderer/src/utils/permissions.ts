export interface PermissionUserLike {
  id?: string | null;
  role?: string | null;
  roles?: Array<{ id?: string | null; name?: string | null; display_name?: string | null }> | null;
  permissions?: string[] | null;
}

export const SYSTEM_ROLES = {
  ADMIN: 'admin',
  MEMBER: 'member',
} as const;

export type SystemRoleName = (typeof SYSTEM_ROLES)[keyof typeof SYSTEM_ROLES];

export const MEMBER_DEFAULT_PERMISSIONS: readonly string[] = [
  'project.create',
  'project.update',
  'knowledge.search',
  'company.read',
] as const;

export interface SystemRoleMeta {
  name: SystemRoleName;
  display_name: string;
  description: string;
}

export const SYSTEM_ROLE_META: Record<SystemRoleName, SystemRoleMeta> = {
  admin: {
    name: 'admin',
    display_name: '管理员',
    description: '系统管理员，可查看与修改全部项目，管理公共资料库、资讯中心与系统配置',
  },
  member: {
    name: 'member',
    display_name: '普通成员',
    description: '独立创建与编写个人标书项目，共享查看采集资讯，检索引用企业公开资料库',
  },
};

export function getRoleDisplayLabel(roleName?: string | null): string {
  const normalized = String(roleName || '').trim().toLowerCase();
  if (normalized === SYSTEM_ROLES.ADMIN) return SYSTEM_ROLE_META.admin.display_name;
  if (normalized === SYSTEM_ROLES.MEMBER || !normalized) return SYSTEM_ROLE_META.member.display_name;
  return String(roleName).trim();
}

export const ADMIN_PERMISSIONS = {
  CONSOLE_VIEW: 'admin.console.view',
  PROJECTS_READ: 'admin.projects.read',
  PROJECTS_MANAGE: 'admin.projects.manage',
  USAGE_READ: 'admin.usage.read',
  MEMBERS_READ: 'admin.members.read',
  SESSIONS_MANAGE: 'admin.sessions.manage',
  AUDIT_READ: 'admin.audit.read',
} as const;

export type AdminPermissionCode = (typeof ADMIN_PERMISSIONS)[keyof typeof ADMIN_PERMISSIONS];

export interface AdminPermissionMeta {
  code: AdminPermissionCode;
  name: string;
  shortName: string;
  description: string;
  impliedCodes?: AdminPermissionCode[];
}

export const ADMIN_PERMISSION_LIST: readonly AdminPermissionMeta[] = [
  {
    code: ADMIN_PERMISSIONS.CONSOLE_VIEW,
    name: '进入管理中心与数据总览',
    shortName: '数据总览',
    description: '查看团队活跃概览、项目阶段分布、消耗趋势、团队产出排行与近期截标提醒',
  },
  {
    code: ADMIN_PERMISSIONS.PROJECTS_READ,
    name: '跨用户项目只读审阅',
    shortName: '全部项目只读',
    description: '查看全团队标书项目、招标摘要、章节编写进度与正文只读预览、合规风险评估',
  },
  {
    code: ADMIN_PERMISSIONS.PROJECTS_MANAGE,
    name: '跨用户项目管理操作',
    shortName: '全部项目管理',
    description: '变更项目负责人、归档/恢复、删除及编辑他人项目（自动隐含跨用户项目只读审阅）',
    impliedCodes: [ADMIN_PERMISSIONS.PROJECTS_READ],
  },
  {
    code: ADMIN_PERMISSIONS.USAGE_READ,
    name: 'Token 用量与费用账单',
    shortName: 'Token 用量',
    description: '按成员/项目/业务环节/模型查看 Token 消耗、参考费用、单项目成本、明细流水与 CSV 对账单',
  },
  {
    code: ADMIN_PERMISSIONS.MEMBERS_READ,
    name: '团队成员效能查看',
    shortName: '团队成员',
    description: '查看成员负责项目数、标书产出字数、Token 与参考费用消耗及最近活跃动态',
  },
  {
    code: ADMIN_PERMISSIONS.SESSIONS_MANAGE,
    name: '在线会话安全管理',
    shortName: '在线会话',
    description: '查看团队在线登录会话（IP/终端设备/活跃时间）并强制下线异常会话（自动隐含团队成员查看）',
    impliedCodes: [ADMIN_PERMISSIONS.MEMBERS_READ],
  },
  {
    code: ADMIN_PERMISSIONS.AUDIT_READ,
    name: '关键操作审计日志',
    shortName: '操作日志',
    description: '检索登录认证、账号权限变更、项目负责人调整与删除、模型与单价配置等操作日志',
  },
] as const;

export const ADMIN_PERMISSION_CODES: readonly AdminPermissionCode[] = ADMIN_PERMISSION_LIST.map(
  (item) => item.code,
);

export const ADMIN_PERMISSION_META: Record<AdminPermissionCode, AdminPermissionMeta> =
  ADMIN_PERMISSION_LIST.reduce(
    (acc, item) => {
      acc[item.code] = item;
      return acc;
    },
    {} as Record<AdminPermissionCode, AdminPermissionMeta>,
  );

/**
 * 权限隐含关系表（v2 精简为 2 组）：key 权限可由数组中的任一更高权限自动隐含满足
 */
export const PERMISSION_IMPLIED_BY: Record<string, readonly string[]> = {
  [ADMIN_PERMISSIONS.PROJECTS_READ]: [ADMIN_PERMISSIONS.PROJECTS_MANAGE],
  [ADMIN_PERMISSIONS.MEMBERS_READ]: [ADMIN_PERMISSIONS.SESSIONS_MANAGE],
};

export interface PermissionCategoryMeta {
  key: string;
  label: string;
  description: string;
  order: number;
}

export const PERMISSION_CATEGORY_META: Record<string, PermissionCategoryMeta> = {
  admin: {
    key: 'admin',
    label: '管理中心',
    description: '数据总览、全部项目审阅与管理、Token 用量账单、团队成员、在线会话与操作日志',
    order: 1,
  },
  project: {
    key: 'project',
    label: '标书项目管理',
    description: '个人项目的创建、状态更新与删除',
    order: 2,
  },
  news: {
    key: 'news',
    label: '资讯与商机监控',
    description: '共享招投标资讯与定时监控任务的删除管理',
    order: 3,
  },
  knowledge: {
    key: 'knowledge',
    label: '企业知识库',
    description: '企业共享知识库的创建、文档上传、检索引用与删除',
    order: 4,
  },
  company: {
    key: 'company',
    label: '企业档案与证照库',
    description: '企业公共档案、证照原件的查看引用、维护及敏感身份信息保护',
    order: 5,
  },
  format: {
    key: 'format',
    label: 'Word 排版模板',
    description: '自定义标书排版样式模板的新建、编辑与删除',
    order: 6,
  },
  settings: {
    key: 'settings',
    label: '平台系统设置',
    description: '模型供应商密钥与单价配置、智能体与 Skill 配置、成员账号与权限管理',
    order: 7,
  },
};

export function getPermissionCategoryMeta(category: string): PermissionCategoryMeta {
  const normalized = String(category || '').trim().toLowerCase();
  if (PERMISSION_CATEGORY_META[normalized]) {
    return PERMISSION_CATEGORY_META[normalized];
  }
  return {
    key: normalized || 'other',
    label: category || '其他权限',
    description: '',
    order: 99,
  };
}

export function isAdminRoleFallback(user: PermissionUserLike | null | undefined): boolean {
  if (!user) return false;
  if (String(user.role || '').trim().toLowerCase() === 'admin') {
    return true;
  }
  if (
    Array.isArray(user.roles) &&
    user.roles.some((r) => String(r?.name || '').trim().toLowerCase() === 'admin')
  ) {
    return true;
  }
  return false;
}

function expandTargetWithImpliers(code: string): string[] {
  const result = new Set<string>([code]);
  const queue = [code];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const impliers = PERMISSION_IMPLIED_BY[current];
    if (!impliers) continue;
    for (const implier of impliers) {
      if (!result.has(implier)) {
        result.add(implier);
        queue.push(implier);
      }
    }
  }
  return Array.from(result);
}

/**
 * 统一细粒度权限判定：
 * 1) 免登录单机模式（authRequired=false）全放行；
 * 2) 团队鉴权模式按 user.permissions 判定，并自动应用隐含权限关系；
 * 3) 当缓存用户尚未刷新出 permissions 字段（undefined / 空数组）时，兼容 admin 角色兜底。
 */
export function hasPermission(
  user: PermissionUserLike | null | undefined,
  code: string,
  authRequired: boolean,
): boolean {
  if (!authRequired) return true;
  if (!user) return false;

  const trimmed = String(code || '').trim();
  if (!trimmed) return false;

  const perms = Array.isArray(user.permissions) ? user.permissions : null;
  if (perms && perms.length > 0) {
    if (perms.includes('*')) return true;
    const acceptedCodes = expandTargetWithImpliers(trimmed);
    return acceptedCodes.some((candidate) => perms.includes(candidate));
  }

  return isAdminRoleFallback(user);
}

export function hasAnyPermission(
  user: PermissionUserLike | null | undefined,
  codes: readonly string[],
  authRequired: boolean,
): boolean {
  if (!codes || codes.length === 0) return false;
  if (!authRequired) return true;
  if (!user) return false;
  return codes.some((code) => hasPermission(user, code, authRequired));
}

export function canAccessAdminConsole(
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
): boolean {
  return hasAnyPermission(user, ADMIN_PERMISSION_CODES, authRequired);
}

export type AdminConsoleTabKey = 'overview' | 'projects' | 'usage' | 'members';

export interface AdminConsoleTabSpec {
  key: AdminConsoleTabKey;
  label: string;
  description: string;
  requiredAnyPermissions: readonly AdminPermissionCode[];
}

export const ADMIN_CONSOLE_TABS: readonly AdminConsoleTabSpec[] = [
  {
    key: 'overview',
    label: '数据总览',
    description: '团队核心指标、消耗与立项趋势、阶段分布、成员产出排行与近期截标提醒',
    requiredAnyPermissions: [ADMIN_PERMISSIONS.CONSOLE_VIEW],
  },
  {
    key: 'projects',
    label: '全部项目',
    description: '查看全团队标书项目、招标摘要、章节正文只读预览、合规风险与负责人管理',
    requiredAnyPermissions: [ADMIN_PERMISSIONS.PROJECTS_READ],
  },
  {
    key: 'usage',
    label: 'Token 用量',
    description: '按成员/项目/业务环节/模型统计 Token 与参考费用、模型单价配置及 CSV 对账单',
    requiredAnyPermissions: [ADMIN_PERMISSIONS.USAGE_READ],
  },
  {
    key: 'members',
    label: '成员与日志',
    description: '团队成员产出画像、在线会话管理与关键操作审计日志',
    requiredAnyPermissions: [
      ADMIN_PERMISSIONS.MEMBERS_READ,
      ADMIN_PERMISSIONS.SESSIONS_MANAGE,
      ADMIN_PERMISSIONS.AUDIT_READ,
    ],
  },
] as const;

export function getVisibleAdminTabs(
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
): AdminConsoleTabSpec[] {
  return ADMIN_CONSOLE_TABS.filter((tab) =>
    hasAnyPermission(user, tab.requiredAnyPermissions, authRequired),
  );
}

export function resolveAdminTab(
  requestedTab: string | null | undefined,
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
): AdminConsoleTabKey | null {
  const visible = getVisibleAdminTabs(user, authRequired);
  if (visible.length === 0) return null;
  const normalized = String(requestedTab || '').trim().toLowerCase() as AdminConsoleTabKey;
  if (visible.some((tab) => tab.key === normalized)) {
    return normalized;
  }
  return visible[0].key;
}

export type SettingsTabKey =
  | 'users'
  | 'rbac'
  | 'agents'
  | 'preferences'
  | 'templates'
  | 'llm'
  | 'usage'
  | 'connection';

export interface SettingsTabAccess {
  authRequired: boolean;
  isElectron: boolean;
  canManageLlm: boolean;
  canViewUsage: boolean;
  canManageAgents: boolean;
  canManageRbac: boolean;
}

export function getSettingsTabAccess(
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
  isElectron: boolean,
): SettingsTabAccess {
  const canManageLlm = hasPermission(user, 'settings.llm', authRequired);
  const canManageAgents = hasPermission(user, 'settings.agent', authRequired);
  const canManageRbac = authRequired && hasPermission(user, 'settings.rbac', authRequired);
  const canViewUsage =
    !authRequired || canManageLlm || hasPermission(user, ADMIN_PERMISSIONS.USAGE_READ, authRequired);
  return {
    authRequired,
    isElectron,
    canManageLlm,
    canViewUsage,
    canManageAgents,
    canManageRbac,
  };
}

export function getDefaultSettingsTab(access: SettingsTabAccess): SettingsTabKey {
  if (access.canManageLlm) return 'llm';
  if (access.canViewUsage) return 'usage';
  if (access.canManageAgents) return 'agents';
  if (access.canManageRbac) return 'users';
  return 'preferences';
}

export function resolveSettingsTabParam(
  param: string | null,
  access: SettingsTabAccess,
): SettingsTabKey | null {
  const fallback = getDefaultSettingsTab(access);
  if (param === 'preferences' || param === 'templates') {
    return param;
  }
  if (param === 'llm') {
    return access.canManageLlm ? 'llm' : fallback;
  }
  if (param === 'usage') {
    return access.canViewUsage ? 'usage' : fallback;
  }
  if (param === 'agents' || param === 'skills') {
    return access.canManageAgents ? 'agents' : fallback;
  }
  if (param === 'users') {
    return access.canManageRbac ? 'users' : fallback;
  }
  if (param === 'rbac') {
    return access.canManageRbac ? 'rbac' : fallback;
  }
  if (param === 'connection') {
    return access.isElectron ? 'connection' : fallback;
  }
  return null;
}
