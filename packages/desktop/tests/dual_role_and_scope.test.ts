import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import axios from 'axios';
import {
  getApiErrorMessage,
  isLlmConfigErrorMessage,
  summarizeErrorText,
  knowledgeApi,
  llmApi,
  projectApi,
  type LoginUser,
  type Project,
} from '../renderer/src/services/api';
import {
  canReadAllProjects,
  partializeAppState,
  resolveEffectiveProjectScope,
  useAppStore,
} from '../renderer/src/stores/appStore';
import {
  ADMIN_PERMISSIONS,
  MEMBER_DEFAULT_PERMISSIONS,
  getDefaultSettingsTab,
  getSettingsTabAccess,
  hasPermission,
  resolveSettingsTabParam,
} from '../renderer/src/utils/permissions';

function ensureTestLocalStorage() {
  const store = new Map<string, string>();
  const current = globalThis.localStorage as Partial<Storage> | undefined;
  if (!current || typeof current.getItem !== 'function' || typeof current.removeItem !== 'function') {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => {
          store.set(key, String(val));
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => {
          store.clear();
        },
        get length() {
          return store.size;
        },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
      },
    });
  }
}

const ADMIN_USER: LoginUser = {
  id: 'admin-1',
  email: 'admin@team.local',
  name: '张管理员',
  role: 'admin',
  avatar: null,
  roles: [{ id: 'role-admin', name: 'admin', display_name: '管理员' }],
  permissions: ['*'],
};

const MEMBER_USER: LoginUser = {
  id: 'member-1',
  email: 'member@team.local',
  name: '李成员',
  role: 'member',
  avatar: null,
  roles: [{ id: 'role-member', name: 'member', display_name: '普通成员' }],
  permissions: [...MEMBER_DEFAULT_PERMISSIONS],
};

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    status: 'generating',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T01:00:00Z',
    ...overrides,
  };
}

describe('双角色权限与平台设置页签路由契约', () => {
  it('普通成员默认仅具备 4 个核心权限码，严禁包含删除与平台维护写权限', () => {
    assert.deepStrictEqual(
      [...MEMBER_DEFAULT_PERMISSIONS],
      ['project.create', 'project.update', 'knowledge.search', 'company.read'],
    );
    for (const allowed of MEMBER_DEFAULT_PERMISSIONS) {
      assert.strictEqual(hasPermission(MEMBER_USER, allowed, true), true);
    }
    const deniedCodes = [
      'project.delete',
      'news.manage',
      'knowledge.create',
      'knowledge.upload',
      'knowledge.delete',
      'company.write',
      'company.sensitive',
      'format.template',
      'settings.llm',
      'settings.agent',
      'settings.rbac',
      ADMIN_PERMISSIONS.CONSOLE_VIEW,
      ADMIN_PERMISSIONS.PROJECTS_READ,
      ADMIN_PERMISSIONS.USAGE_READ,
    ];
    for (const denied of deniedCodes) {
      assert.strictEqual(hasPermission(MEMBER_USER, denied, true), false, `普通成员不应具备 ${denied}`);
    }
  });

  it('普通成员进入平台设置默认落到 preferences，屏蔽 usage/llm/agents/users/rbac', () => {
    const access = getSettingsTabAccess(MEMBER_USER, true, false);
    assert.strictEqual(access.canManageLlm, false);
    assert.strictEqual(access.canViewUsage, false);
    assert.strictEqual(access.canManageAgents, false);
    assert.strictEqual(access.canManageRbac, false);

    assert.strictEqual(getDefaultSettingsTab(access), 'preferences');
    assert.strictEqual(resolveSettingsTabParam(null, access), null);
    assert.strictEqual(resolveSettingsTabParam('preferences', access), 'preferences');
    assert.strictEqual(resolveSettingsTabParam('templates', access), 'templates');
    assert.strictEqual(resolveSettingsTabParam('usage', access), 'preferences');
    assert.strictEqual(resolveSettingsTabParam('llm', access), 'preferences');
    assert.strictEqual(resolveSettingsTabParam('agents', access), 'preferences');
    assert.strictEqual(resolveSettingsTabParam('users', access), 'preferences');
    assert.strictEqual(resolveSettingsTabParam('rbac', access), 'preferences');
  });

  it('管理员与拥有 admin.usage.read 的账号可正常查看调用与用量统计', () => {
    const adminAccess = getSettingsTabAccess(ADMIN_USER, true, true);
    assert.strictEqual(adminAccess.canManageLlm, true);
    assert.strictEqual(adminAccess.canViewUsage, true);
    assert.strictEqual(adminAccess.canManageRbac, true);
    assert.strictEqual(getDefaultSettingsTab(adminAccess), 'llm');
    assert.strictEqual(resolveSettingsTabParam('usage', adminAccess), 'usage');
    assert.strictEqual(resolveSettingsTabParam('users', adminAccess), 'users');
    assert.strictEqual(resolveSettingsTabParam('rbac', adminAccess), 'rbac');

    const usageReader = { ...MEMBER_USER, permissions: [...MEMBER_DEFAULT_PERMISSIONS, ADMIN_PERMISSIONS.USAGE_READ] };
    const usageAccess = getSettingsTabAccess(usageReader, true, false);
    assert.strictEqual(usageAccess.canManageLlm, false);
    assert.strictEqual(usageAccess.canViewUsage, true);
    assert.strictEqual(resolveSettingsTabParam('usage', usageAccess), 'usage');
  });
});

describe('appStore 项目视角切换与跨用户项目防踢丢保护', () => {
  it('projectScope 默认 mine、不写入 localStorage 持久化，登出与重置归回 mine', () => {
    ensureTestLocalStorage();
    useAppStore.setState({
      authRequired: true,
      user: ADMIN_USER,
      token: 'tok-admin',
      projectScope: 'mine',
      projects: [],
      currentProjectId: null,
    });

    assert.strictEqual(useAppStore.getState().projectScope, 'mine');
    useAppStore.getState().setProjectScope('all');
    assert.strictEqual(useAppStore.getState().projectScope, 'all');

    const persisted = partializeAppState(useAppStore.getState()) as Record<string, unknown>;
    assert.strictEqual('projectScope' in persisted, false);

    useAppStore.getState().resetProjects();
    assert.strictEqual(useAppStore.getState().projectScope, 'mine');

    useAppStore.getState().setProjectScope('all');
    assert.strictEqual(useAppStore.getState().projectScope, 'all');
    useAppStore.getState().logout();
    assert.strictEqual(useAppStore.getState().projectScope, 'mine');
  });

  it('普通成员无法切到 all 视角，refreshProjects("all") 自动降级为 mine', async () => {
    ensureTestLocalStorage();
    assert.strictEqual(canReadAllProjects(MEMBER_USER, true), false);
    assert.strictEqual(resolveEffectiveProjectScope('all', 'mine', MEMBER_USER, true), 'mine');
    assert.strictEqual(canReadAllProjects(ADMIN_USER, true), true);
    assert.strictEqual(resolveEffectiveProjectScope('all', 'mine', ADMIN_USER, true), 'all');
    assert.strictEqual(resolveEffectiveProjectScope(undefined, 'all', ADMIN_USER, true), 'all');

    const origList = projectApi.list;
    const requestedScopes: Array<'mine' | 'all' | undefined> = [];
    const memberProj = makeProject({
      id: 'm-1',
      name: '成员个人标书',
      user_id: MEMBER_USER.id,
      owner_name: MEMBER_USER.name,
    });

    projectApi.list = (async (scope?: 'mine' | 'all') => {
      requestedScopes.push(scope);
      return { data: { projects: [memberProj] } } as never;
    }) as typeof projectApi.list;

    try {
      useAppStore.setState({
        authRequired: true,
        user: MEMBER_USER,
        token: 'tok-member',
        projectScope: 'mine',
        projects: [],
        currentProjectId: null,
      });

      await useAppStore.getState().refreshProjects('all');
      assert.deepStrictEqual(requestedScopes, ['mine']);
      assert.strictEqual(useAppStore.getState().projectScope, 'mine');
      assert.strictEqual(useAppStore.getState().currentProjectId, 'm-1');
    } finally {
      projectApi.list = origList;
    }
  });

  it('管理员在 mine 视角审阅他人项目时，无参 refreshProjects() 通过 get 接口保住跨用户项目不踢丢', async () => {
    ensureTestLocalStorage();
    const origList = projectApi.list;
    const origGet = projectApi.get;

    const adminOwn = makeProject({
      id: 'admin-p1',
      name: '管理员自己的项目',
      user_id: ADMIN_USER.id,
      owner_name: ADMIN_USER.name,
    });
    const memberProjInitial = makeProject({
      id: 'member-p1',
      name: '小李的智慧园区项目',
      user_id: MEMBER_USER.id,
      owner_name: MEMBER_USER.name,
      owner_email: MEMBER_USER.email,
      status: 'interpreting',
    });
    const memberProjFresh = {
      ...memberProjInitial,
      status: 'generating',
    };

    let getCalledWith: string | null = null;
    projectApi.list = (async (scope?: 'mine' | 'all') => {
      return {
        data: {
          projects: scope === 'all' ? [adminOwn, memberProjFresh] : [adminOwn],
        },
      } as never;
    }) as typeof projectApi.list;
    projectApi.get = (async (id: string) => {
      getCalledWith = id;
      return { data: memberProjFresh } as never;
    }) as typeof projectApi.get;

    try {
      useAppStore.setState({
        authRequired: true,
        user: ADMIN_USER,
        token: 'tok-admin',
        projectScope: 'mine',
        projects: [adminOwn],
        currentProjectId: adminOwn.id,
      });

      // 模拟管理员从管理中心点击「进入审阅」成员项目
      useAppStore.getState().upsertProject(memberProjInitial);
      useAppStore.getState().setCurrentProject(memberProjInitial.id);

      // 业务页触发无参 refreshProjects()
      await useAppStore.getState().refreshProjects();

      assert.strictEqual(getCalledWith, 'member-p1');
      assert.strictEqual(useAppStore.getState().projectScope, 'mine');
      assert.strictEqual(useAppStore.getState().currentProjectId, 'member-p1');
      assert.strictEqual(useAppStore.getState().projects[0]?.id, 'member-p1');
      assert.strictEqual(useAppStore.getState().projects[0]?.status, 'generating');
      assert.strictEqual(useAppStore.getState().projects[0]?.owner_name, MEMBER_USER.name);

      // 显式切到 all 视角后，后续无参 refreshProjects() 自动沿用 all
      await useAppStore.getState().refreshProjects('all');
      assert.strictEqual(useAppStore.getState().projectScope, 'all');
      assert.strictEqual(useAppStore.getState().projects.length, 2);
      assert.strictEqual(useAppStore.getState().currentProjectId, 'member-p1');

      // 显式切回 mine 视角时，严格显示本人项目
      await useAppStore.getState().refreshProjects('mine');
      assert.strictEqual(useAppStore.getState().projectScope, 'mine');
      assert.deepStrictEqual(
        useAppStore.getState().projects.map((p) => p.id),
        ['admin-p1'],
      );
      assert.strictEqual(useAppStore.getState().currentProjectId, 'admin-p1');
    } finally {
      projectApi.list = origList;
      projectApi.get = origGet;
    }
  });

  it('跨用户项目在 get 瞬断时保留 prevProject，若返回 404 已删除则安全回落', async () => {
    ensureTestLocalStorage();
    const origList = projectApi.list;
    const origGet = projectApi.get;

    const adminOwn = makeProject({
      id: 'admin-p1',
      name: '管理员自己的项目',
      user_id: ADMIN_USER.id,
      owner_name: ADMIN_USER.name,
    });
    const memberProj = makeProject({
      id: 'member-p2',
      name: '成员待审项目',
      user_id: MEMBER_USER.id,
      owner_name: MEMBER_USER.name,
    });

    projectApi.list = (async () => ({ data: { projects: [adminOwn] } }) as never) as typeof projectApi.list;

    try {
      // 1) 网络抖动（无 404/403）：保住 prevProject
      projectApi.get = (async () => {
        throw new Error('Network Timeout');
      }) as typeof projectApi.get;

      useAppStore.setState({
        authRequired: true,
        user: ADMIN_USER,
        token: 'tok-admin',
        projectScope: 'mine',
        projects: [memberProj, adminOwn],
        currentProjectId: memberProj.id,
      });

      await useAppStore.getState().refreshProjects();
      assert.strictEqual(useAppStore.getState().currentProjectId, 'member-p2');
      assert.strictEqual(useAppStore.getState().projects[0]?.id, 'member-p2');

      // 2) 项目已被删除（404）：不保留僵尸项目，安全回落到本人活跃项目
      projectApi.get = (async () => {
        const err = new Error('Not Found') as Error & { response?: { status: number } };
        err.response = { status: 404 };
        throw err;
      }) as typeof projectApi.get;

      await useAppStore.getState().refreshProjects();
      assert.strictEqual(useAppStore.getState().currentProjectId, 'admin-p1');
      assert.deepStrictEqual(
        useAppStore.getState().projects.map((p) => p.id),
        ['admin-p1'],
      );
    } finally {
      projectApi.list = origList;
      projectApi.get = origGet;
    }
  });
});

describe('极简双角色界面契约静态检查（无权限码泄露、无误导写删入口）', () => {
  const srcDir = path.resolve(process.cwd(), 'renderer/src');
  const read = (relPath: string) => fs.readFileSync(path.join(srcDir, relPath), 'utf-8');

  it('公开资料库与用量页不向普通用户展示英文内部权限码', () => {
    const profileSrc = read('components/company/CompanyProfilePanel.tsx');
    assert.strictEqual(profileSrc.includes('缺少 <code>company.write</code>'), false);
    // 只读说明已精简，仍须给出面向用户的说明而非权限码
    assert.ok(profileSrc.includes('只读，如需修改请联系管理员'));

    const assetsSrc = read('components/company/CompanyAssetsPanel.tsx');
    assert.strictEqual(assetsSrc.includes('缺少 company.sensitive'), false);
    assert.ok(assetsSrc.includes('敏感身份原件已受隐私保护'));

    const usageTabSrc = read('components/admin/UsageTab.tsx');
    assert.strictEqual(usageTabSrc.includes('（settings.llm）'), false);
  });

  it('工作台、资讯中心、知识库、样式模板与设置页完成双角色极简权限守卫', () => {
    const dashboardSrc = read('pages/DashboardPage.tsx');
    assert.ok(dashboardSrc.includes("hasPermission(user, 'project.delete', authRequired)"));
    assert.ok(dashboardSrc.includes('我的项目'));
    assert.ok(dashboardSrc.includes('全部项目'));
    assert.ok(dashboardSrc.includes('owner_name'));

    const newsSrc = read('pages/NewsPage.tsx');
    assert.ok(newsSrc.includes("hasPermission(user, 'news.manage', authRequired)"));
    assert.ok(newsSrc.includes('creator_name'));

    const kbSrc = read('pages/KnowledgePage.tsx');
    assert.ok(kbSrc.includes("hasPermission(user, 'knowledge.create', authRequired)"));
    assert.ok(kbSrc.includes("hasPermission(user, 'knowledge.upload', authRequired)"));
    assert.ok(kbSrc.includes("hasPermission(user, 'knowledge.delete', authRequired)"));
    // 只读成员看到统一的一行只读说明
    assert.ok(kbSrc.includes('只读，如需修改请联系管理员'));

    const templateSrc = read('components/settings/StyleTemplateSettingsPanel.tsx');
    assert.ok(templateSrc.includes("hasPermission(user, 'format.template', authRequired)"));

    const settingsSrc = read('pages/SettingsPage.tsx');
    assert.strictEqual(settingsSrc.includes('新建角色'), false);
    assert.strictEqual(settingsSrc.includes('deleteRole'), false);
    assert.ok(settingsSrc.includes('canViewUsage'));

    const sidebarSrc = read('components/layout/Sidebar.tsx');
    assert.ok(sidebarSrc.includes('运行参数 / 样式模板'));
    assert.ok(sidebarSrc.includes('模型 / 模板 / 智能体 / 成员权限'));

    const projectsTabSrc = read('components/admin/ProjectsTab.tsx');
    assert.ok(projectsTabSrc.includes('owner_name: project.owner?.name'));
    assert.ok(projectsTabSrc.includes('owner_email: project.owner?.email'));

    const membersTabSrc = read('components/admin/MembersAndLogsTab.tsx');
    assert.ok(membersTabSrc.includes('全部角色'));
    assert.ok(membersTabSrc.includes('普通成员'));
  });
});

describe('Phase 2 统一错误处理与 API 契约（api.ts）', () => {
  const makeAxiosErr = (overrides: {
    message?: string;
    code?: string;
    status?: number;
    data?: unknown;
  }) => {
    const err = new axios.AxiosError(
      overrides.message ?? 'Request failed',
      overrides.code,
      undefined,
      undefined,
      overrides.status !== undefined
        ? ({
            status: overrides.status,
            statusText: '',
            headers: {},
            config: {} as never,
            data: overrides.data,
          } as never)
        : undefined,
    );
    return err;
  };

  it('将网络断开、超时与 FastAPI 422 数组错误转译为友好中文提示（不泄露原始 JSON）', () => {
    const netErr = makeAxiosErr({ message: 'Network Error', code: 'ERR_NETWORK' });
    assert.strictEqual(
      getApiErrorMessage(netErr),
      '无法连接到服务，请检查网络或确认本地服务已启动',
    );

    const fetchErr = new Error('Failed to fetch');
    assert.strictEqual(
      getApiErrorMessage(fetchErr),
      '无法连接到服务，请检查网络或确认本地服务已启动',
    );

    const timeoutErr = makeAxiosErr({
      message: 'timeout of 15000ms exceeded',
      code: 'ECONNABORTED',
    });
    assert.strictEqual(getApiErrorMessage(timeoutErr), '请求响应超时，请稍后重试');

    const validationErr = makeAxiosErr({
      status: 422,
      data: {
        detail: [
          { loc: ['body', 'name'], msg: 'Field required' },
          { loc: ['body', 'email'], msg: 'value is not a valid email address' },
        ],
      },
    });
    const validationMsg = getApiErrorMessage(validationErr, '保存失败');
    assert.strictEqual(validationMsg.includes('[{"loc"'), false);
    assert.strictEqual(validationMsg.includes('Field required'), false);
    assert.ok(validationMsg.includes('必填') || validationMsg.includes('填写'));
  });

  it('按 HTTP 状态码与 AGENT_DISABLED 返回清晰中文文案', () => {
    assert.strictEqual(
      getApiErrorMessage(makeAxiosErr({ status: 401 })),
      '登录状态已过期，请重新登录',
    );
    assert.strictEqual(
      getApiErrorMessage(makeAxiosErr({ status: 403 })),
      '当前账号暂无此操作权限，请联系管理员',
    );
    assert.strictEqual(
      getApiErrorMessage(makeAxiosErr({ status: 404 }), '读取项目失败'),
      '读取项目失败，目标资源不存在或已被移除',
    );
    assert.strictEqual(
      getApiErrorMessage(makeAxiosErr({ status: 429 })),
      '当前请求过于频繁，请稍后再试',
    );
    assert.strictEqual(
      getApiErrorMessage(makeAxiosErr({ status: 502 }), '导出失败'),
      '导出失败，服务暂时异常，请稍后重试',
    );

    const agentDisabledMsg = getApiErrorMessage(
      makeAxiosErr({
        status: 409,
        data: { code: 'AGENT_DISABLED', detail: '智能体 tender_interpreter 已停用' },
      }),
    );
    assert.ok(agentDisabledMsg.includes('智能体配置'));
    assert.strictEqual(agentDisabledMsg.includes('Agent 模型配置'), false);
  });

  it('后端错误里的 Python 堆栈与服务器路径不上屏，只留可读摘要', () => {
    const traced = [
      '尚未配置对话模型 API Key，请先在「平台设置 → 模型配置」中配置',
      'Traceback (most recent call last):',
      '  File "/Users/dev/BidMaster-Pro/backend/core/skill_engine/base.py", line 48, in run',
      '    raise LLMConfigError(msg)',
      'core.errors.LLMConfigError: 尚未配置对话模型 API Key',
    ].join('\n');
    const summary = summarizeErrorText(traced);
    assert.strictEqual(summary, '尚未配置对话模型 API Key，请先在「平台设置 → 模型配置」中配置');

    // 只有堆栈时取最后一行的异常消息；带堆栈的文本里行内的服务器路径一并去掉；网址不动
    const onlyTrace = 'Traceback (most recent call last):\n  File "/srv/app/x.py", line 3, in f\nValueError: 招标文件解析失败';
    assert.strictEqual(summarizeErrorText(onlyTrace), '招标文件解析失败');
    assert.strictEqual(
      summarizeErrorText(`读取 /srv/app/data/a.docx 失败\n${onlyTrace}`),
      '读取 失败',
    );
    // 不带堆栈的普通错误说明原样返回（不截断、不删路径）
    assert.strictEqual(summarizeErrorText('读取 /srv/app/data/a.docx 失败'), '读取 /srv/app/data/a.docx 失败');
    const longPlain = '导入失败：'.padEnd(400, '第 3 行金额格式不正确；');
    assert.strictEqual(summarizeErrorText(longPlain), longPlain);
    assert.strictEqual(
      summarizeErrorText('请求 https://api.example.com/v1/chat.json 超出配额'),
      '请求 https://api.example.com/v1/chat.json 超出配额',
    );

    // 经 getApiErrorMessage 转出的 detail 同样清洗
    const apiErr = makeAxiosErr({ status: 500, data: { detail: traced } });
    assert.strictEqual(getApiErrorMessage(apiErr).includes('Traceback'), false);
    assert.strictEqual(getApiErrorMessage(apiErr).includes('/Users/'), false);
  });

  it('准确识别 AI 模型密钥配置错误并暴露 readiness 与知识库文档管理契约', () => {
    assert.strictEqual(isLlmConfigErrorMessage('尚未配置对话模型 API Key，请先配置'), true);
    assert.strictEqual(isLlmConfigErrorMessage('AuthenticationError: invalid api_key'), true);
    assert.strictEqual(isLlmConfigErrorMessage('项目不存在或已被删除'), false);
    assert.strictEqual(isLlmConfigErrorMessage(''), false);

    assert.strictEqual(typeof llmApi.getReadiness, 'function');
    assert.strictEqual(typeof knowledgeApi.listDocuments, 'function');
    assert.strictEqual(typeof knowledgeApi.deleteDocument, 'function');
  });
});

describe('Phase 2 全局外壳与核心 3 步流水线体验与权限回归', () => {
  const srcDir = path.resolve(process.cwd(), 'renderer/src');
  const read = (relPath: string) => fs.readFileSync(path.join(srcDir, relPath), 'utf-8');

  it('全局导航外壳清理空铃铛、统一文案并守卫智能体停用入口', () => {
    const headerSrc = read('components/layout/Header.tsx');
    assert.strictEqual(headerSrc.includes('暂无新通知'), false);
    assert.strictEqual(headerSrc.includes('showNotif'), false);
    assert.ok(headerSrc.includes('返回工作台'));

    const layoutSrc = read('components/layout/AppLayout.tsx');
    assert.ok(layoutSrc.includes("hasPermission(user, 'settings.agent', authRequired)"));
    assert.ok(layoutSrc.includes('/settings?tab=agents'));
    assert.strictEqual(layoutSrc.includes('Agent 模型配置'), false);

    const sidebarSrc = read('components/layout/Sidebar.tsx');
    assert.strictEqual(sidebarSrc.includes('Token用量'), false);
    assert.ok(sidebarSrc.includes('用量与费用'));
    assert.ok(sidebarSrc.includes('模型 / 样式模板 / 智能体 / 参数'));
  });

  it('工作台与第一步解读补齐 AI 就绪引导、项目归档、一键解读与无原生 confirm 删除', () => {
    const dashboardSrc = read('pages/DashboardPage.tsx');
    assert.match(dashboardSrc, /llmApi\s*\.\s*getReadiness\s*\(/);
    assert.ok(dashboardSrc.includes("hasPermission(user, 'project.update', authRequired)"));
    assert.ok(dashboardSrc.includes('handleArchiveProject'));

    const interpretSrc = read('pages/InterpretPage.tsx');
    assert.match(interpretSrc, /llmApi\s*\.\s*getReadiness\s*\(/);
    assert.ok(interpretSrc.includes('handleUploadAndInterpret'));
    assert.ok(interpretSrc.includes('上传并一键 AI 解读'));
    assert.ok(interpretSrc.includes('DOC_METADATA_LABELS'));
    assert.ok(interpretSrc.includes('isLlmConfigErrorMessage'));
    assert.strictEqual(interpretSrc.includes('window.confirm'), false);
  });

  it('第二步标书生成移除死代码闸门视图、补齐取消能力并清理黑话与权限门控', () => {
    const generateSrc = read('pages/GeneratePage.tsx');
    assert.strictEqual(generateSrc.includes("activeSection === 'gate'"), false);
    assert.strictEqual(generateSrc.includes('listGates'), false);
    assert.strictEqual(generateSrc.includes('编辑正文源码'), false);
    assert.strictEqual(generateSrc.includes('闸门'), false);
    assert.ok(generateSrc.includes('handleCancelOutlineTask'));
    assert.ok(generateSrc.includes('handleCancelPipelineTask'));
    assert.ok(generateSrc.includes('handleCancelExpandTask'));
    assert.ok(generateSrc.includes('改写选中段落'));
    assert.ok(generateSrc.includes("hasPermission(user, 'settings.llm', authRequired)"));
    assert.ok(generateSrc.includes("hasPermission(user, 'company.write', authRequired)"));
  });

  it('第三步导出审核前置快捷导出、修正底部矛盾文案并隐藏原始模板代码', () => {
    const exportSrc = read('pages/ExportPage.tsx');
    // 卡片一的快捷导出已收敛为跳到导出区的「去导出」锚点，导出按钮只保留下方一套
    assert.strictEqual(exportSrc.includes('快捷导出 Word'), false);
    assert.ok(exportSrc.includes("getElementById('export-delivery-section')"));
    assert.strictEqual(exportSrc.includes('不阻塞直接导出'), false);
    assert.ok(exportSrc.includes('导出前需人工确认'));
    assert.ok(exportSrc.includes("hasPermission(user, 'company.write', authRequired)"));
    assert.strictEqual(exportSrc.includes('[[证照:'), false);
  });
});
