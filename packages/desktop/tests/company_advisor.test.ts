import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildAssetPageUrl,
  buildCertTag,
  buildKnowledgeUrl,
  computeExpiryStatusFromDate,
  extractProfileFromResponse,
  FALLBACK_ADVISOR_EXAMPLES,
  FALLBACK_PLACEHOLDER_SPECS,
  FALLBACK_STANDARD_ASSET_SLOTS,
  FLOATING_ADVISOR_DOCKED_STORAGE_KEY,
  formatBytes,
  formatCitationLocation,
  formatExpiryMeta,
  formatProjectLiveContextStatus,
  getAssistantPageContext,
  getProjectStageBadge,
  getProjectStageStarterQuestions,
  getRouteStarterQuestions,
  getSlotMaxPdfPages,
  hasCompanyPermission,
  isMaskedSensitiveValue,
  isProjectAssistantRoute,
  normalizeAdvisorActionRoute,
  normalizeAdvisorExamples,
  normalizeAssetSlotMeta,
  normalizeAssistantActionRoute,
  normalizePlaceholderSpec,
  OPEN_GLOBAL_ASSISTANT_EVENT,
  OPEN_PLACEMENT_ADVISOR_EVENT,
  parseAdvisorUrlTrigger,
  parseAssistantBlocks,
  parseAssistantInline,
  parseAssistantUrlTrigger,
  parseKnowledgeSearchParams,
  readFloatingAdvisorDocked,
  resolveAssistantTabOnContextChange,
  resolveAssistantUrlTriggerMode,
  resolveDefaultAssistantTab,
  serializeOutlineNodesForAssistant,
  validateCustomSlotKey,
  validatePdfPageRangeInput,
  writeFloatingAdvisorDocked,
} from '../renderer/src/components/company/companyHelpers';
import { useAssistantContextStore } from '../renderer/src/stores/assistantContextStore';

describe('KnowledgePage 3 页签路由与全局 AI 助手唤起触发解析', () => {
  it('默认或非法 tab 回退为 kb 且 openAdvisor 默认为 false', () => {
    assert.deepStrictEqual(parseKnowledgeSearchParams(''), {
      tab: 'kb',
      slot: '',
      section: '',
      suggestKb: '',
      openAdvisor: false,
    });
    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=unknown&slot=business_license'), {
      tab: 'kb',
      slot: 'business_license',
      section: '',
      suggestKb: '',
      openAdvisor: false,
    });
    assert.strictEqual(parseKnowledgeSearchParams('?advisor=0').openAdvisor, false);
    assert.strictEqual(parseKnowledgeSearchParams('?assistant=0').openAdvisor, false);
  });

  it('正确解析 3 个实体页签 (kb/profile/assets) 与 ?assistant=1 / ?advisor=1 / ?tab=advisor', () => {
    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=profile&section=sensitive'), {
      tab: 'profile',
      slot: '',
      section: 'sensitive',
      suggestKb: '',
      openAdvisor: false,
    });

    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=assets&slot=shareholder_id'), {
      tab: 'assets',
      slot: 'shareholder_id',
      section: '',
      suggestKb: '',
      openAdvisor: false,
    });

    const kbUrl = buildKnowledgeUrl({ tab: 'kb', suggestKb: '历史优秀标书库' });
    const parsedKb = parseKnowledgeSearchParams(kbUrl.split('?')[1]);
    assert.strictEqual(parsedKb.tab, 'kb');
    assert.strictEqual(parsedKb.suggestKb, '历史优秀标书库');
    assert.strictEqual(parsedKb.openAdvisor, false);

    assert.strictEqual(buildKnowledgeUrl({ advisor: true }), '/knowledge?advisor=1');
    assert.strictEqual(
      buildKnowledgeUrl({ tab: 'assets', advisor: true }),
      '/knowledge?tab=assets&advisor=1',
    );

    assert.strictEqual(parseKnowledgeSearchParams('?assistant=1').openAdvisor, true);
    assert.strictEqual(parseKnowledgeSearchParams('?advisor=1').openAdvisor, true);
    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=assets&advisor=1'), {
      tab: 'assets',
      slot: '',
      section: '',
      suggestKb: '',
      openAdvisor: true,
    });
    // 向后兼容旧链接 ?tab=advisor：回退到 kb 实体页签并触发打开悬浮助手
    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=advisor'), {
      tab: 'kb',
      slot: '',
      section: '',
      suggestKb: '',
      openAdvisor: true,
    });
  });

  it('parseAdvisorUrlTrigger / parseAssistantUrlTrigger 支持 ?assistant=1、?advisor=1 与兼容 ?tab=advisor', () => {
    assert.strictEqual(parseAssistantUrlTrigger, parseAdvisorUrlTrigger);

    assert.deepStrictEqual(parseAdvisorUrlTrigger('/export', '?assistant=1'), {
      shouldOpen: true,
      cleanedSearch: '',
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/knowledge', '?tab=profile&assistant=true'), {
      shouldOpen: true,
      cleanedSearch: '?tab=profile',
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/knowledge', '?advisor=1'), {
      shouldOpen: true,
      cleanedSearch: '',
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/knowledge', '?tab=assets&advisor=1'), {
      shouldOpen: true,
      cleanedSearch: '?tab=assets',
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/knowledge', '?tab=advisor'), {
      shouldOpen: true,
      cleanedSearch: '?tab=kb',
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/generate', '?tab=generate&advisor=true&assistant=1'), {
      shouldOpen: true,
      cleanedSearch: '?tab=generate',
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/export', '?tab=advisor'), {
      shouldOpen: false,
      cleanedSearch: null,
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/knowledge', '?tab=profile'), {
      shouldOpen: false,
      cleanedSearch: null,
    });
    assert.deepStrictEqual(parseAdvisorUrlTrigger('/knowledge', '?assistant=0'), {
      shouldOpen: false,
      cleanedSearch: null,
    });
  });

  it('悬浮助手右侧贴边收起状态持久化安全读写与事件常量兼容', () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    assert.strictEqual(readFloatingAdvisorDocked(mockStorage), false);
    writeFloatingAdvisorDocked(true, mockStorage);
    assert.strictEqual(store.get(FLOATING_ADVISOR_DOCKED_STORAGE_KEY), '1');
    assert.strictEqual(readFloatingAdvisorDocked(mockStorage), true);
    writeFloatingAdvisorDocked(false, mockStorage);
    assert.strictEqual(store.get(FLOATING_ADVISOR_DOCKED_STORAGE_KEY), '0');
    assert.strictEqual(readFloatingAdvisorDocked(mockStorage), false);

    // 存储不可用时优雅回退
    const brokenStorage = {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {
        throw new Error('storage blocked');
      },
    };
    assert.strictEqual(readFloatingAdvisorDocked(brokenStorage), false);
    assert.doesNotThrow(() => writeFloatingAdvisorDocked(true, brokenStorage));
    assert.strictEqual(OPEN_GLOBAL_ASSISTANT_EVENT, 'bidmaster:open-global-assistant');
    assert.strictEqual(OPEN_PLACEMENT_ADVISOR_EVENT, 'bidmaster:open-placement-advisor');
  });

  it('布局契约：Header 无顶栏按钮、KnowledgePage 仅 3 页签、AppLayout 单点挂载 FloatingAssistant、ExportPage 无冗余按钮', () => {
    const headerSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/components/layout/Header.tsx'),
      'utf-8',
    );
    assert.strictEqual(headerSrc.includes('文件放哪儿'), false);
    assert.strictEqual(headerSrc.includes('tab=advisor'), false);

    const knowledgeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/pages/KnowledgePage.tsx'),
      'utf-8',
    );
    const tabMatches = knowledgeSrc.match(/<TabsTrigger\b/g) || [];
    assert.strictEqual(tabMatches.length, 3);
    assert.strictEqual(knowledgeSrc.includes('PlacementAdvisorPanel'), false);
    assert.strictEqual(knowledgeSrc.includes('FloatingPlacementAdvisor'), false);
    assert.strictEqual(knowledgeSrc.includes('FloatingAssistant'), false);

    const appLayoutSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/components/layout/AppLayout.tsx'),
      'utf-8',
    );
    const mountMatches = appLayoutSrc.match(/<FloatingAssistant\b/g) || [];
    assert.strictEqual(mountMatches.length, 1);
    assert.strictEqual(appLayoutSrc.includes('FloatingPlacementAdvisor'), false);
    assert.ok(
      appLayoutSrc.indexOf('return <Navigate to="/login"') < appLayoutSrc.indexOf('<FloatingAssistant'),
      'FloatingAssistant 必须位于鉴权重定向守卫之后，确保不在 /login 渲染',
    );

    const exportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/pages/ExportPage.tsx'),
      'utf-8',
    );
    assert.strictEqual(exportSrc.includes('文件放哪儿'), false);
    assert.strictEqual(exportSrc.includes('openFloatingPlacementAdvisor'), false);
    assert.strictEqual(exportSrc.includes('维护企业档案'), true);
    assert.strictEqual(exportSrc.includes('去上传证照'), true);
  });
});

describe('通用 AI 助手上下文感知、路由白名单、轻量富文本解析与纯文字边界', () => {
  it('旧归类组件已删除，FloatingAssistant 严禁文件上传/拖拽探测与五分区卡片 UI', () => {
    assert.strictEqual(
      fs.existsSync(
        path.resolve(process.cwd(), 'renderer/src/components/company/FloatingPlacementAdvisor.tsx'),
      ),
      false,
    );
    assert.strictEqual(
      fs.existsSync(
        path.resolve(process.cwd(), 'renderer/src/components/company/PlacementAdvisorPanel.tsx'),
      ),
      false,
    );

    const assistantPath = path.resolve(
      process.cwd(),
      'renderer/src/components/company/FloatingAssistant.tsx',
    );
    const source = fs.readFileSync(assistantPath, 'utf-8');
    assert.strictEqual(source.includes('type="file"'), false, 'FloatingAssistant 不得包含文件选择器');
    assert.strictEqual(source.includes('onDrop'), false, 'FloatingAssistant 不得包含拖拽文件逻辑');
    assert.strictEqual(source.includes('FileReader'), false, 'FloatingAssistant 不得包含 FileReader');
    assert.strictEqual(source.includes('.arrayBuffer('), false, 'FloatingAssistant 不得包含 .arrayBuffer(');
    assert.strictEqual(source.includes('.text('), false, 'FloatingAssistant 不得包含 .text(');
    assert.strictEqual(source.includes('new FormData('), false, 'FloatingAssistant 不得包含 FormData');
    assert.strictEqual(source.includes('FIVE_ZONE_GUIDE'), false, 'FloatingAssistant 不得内嵌五分区大卡片');
    assert.strictEqual(source.includes('isComposing'), true, 'FloatingAssistant 必须保护中文输入法组合态回车');
    assert.strictEqual(source.includes('companyApi.assistantChat'), true, 'FloatingAssistant 必须调用 assistantChat');
    assert.strictEqual(source.includes('normalizeAssistantActionRoute'), true, 'FloatingAssistant 必须校验动作跳转路由');
  });

  it('getAssistantPageContext 与 getRouteStarterQuestions 精准覆盖全部 9 个模块及子页签', () => {
    assert.deepStrictEqual(getAssistantPageContext('/knowledge', '?tab=assets'), {
      route: '/knowledge',
      tab: 'assets',
      label: '知识库 · 资质证照库',
    });
    assert.deepStrictEqual(getAssistantPageContext('/knowledge', '?tab=profile'), {
      route: '/knowledge',
      tab: 'profile',
      label: '知识库 · 企业基础档案',
    });
    assert.deepStrictEqual(getAssistantPageContext('/knowledge', '?tab=profile&section=sensitive'), {
      route: '/knowledge',
      tab: 'profile',
      label: '知识库 · 企业敏感档案',
    });
    assert.deepStrictEqual(getAssistantPageContext('/knowledge', ''), {
      route: '/knowledge',
      tab: 'kb',
      label: '知识库 · 参考文档库',
    });
    assert.deepStrictEqual(getAssistantPageContext('/settings', '?tab=llm'), {
      route: '/settings',
      tab: 'llm',
      label: '平台设置 · 模型配置',
    });
    assert.deepStrictEqual(getAssistantPageContext('/admin', ''), {
      route: '/admin',
      tab: '',
      label: '管理中心',
    });
    assert.deepStrictEqual(getAssistantPageContext('/admin', '?tab=usage'), {
      route: '/admin',
      tab: 'usage',
      label: '管理中心 · 用量与费用',
    });
    assert.deepStrictEqual(getAssistantPageContext('/', ''), {
      route: '/dashboard',
      tab: '',
      label: '工作台',
    });

    const routeSamples: Array<[string, string]> = [
      ['/dashboard', ''],
      ['/', ''],
      ['/news', ''],
      ['/interpret', ''],
      ['/generate', ''],
      ['/generate', '?tab=outline'],
      ['/export', ''],
      ['/check', '?mode=project'],
      ['/format', '?tab=revision'],
      ['/knowledge', '?tab=kb'],
      ['/knowledge', '?tab=profile'],
      ['/knowledge', '?tab=assets'],
      ['/admin', '?tab=projects'],
      ['/settings', '?tab=llm'],
    ];
    for (const [pathname, search] of routeSamples) {
      const starters = getRouteStarterQuestions(pathname, search);
      assert.ok(
        starters.length >= 3 && starters.length <= 4,
        `${pathname}${search} 应提供 3-4 条定制提问，实际为 ${starters.length}`,
      );
      assert.strictEqual(new Set(starters).size, starters.length, `${pathname}${search} 提问不应重复`);
    }

    const kbStarters = getRouteStarterQuestions('/knowledge', '?tab=kb');
    const profileStarters = getRouteStarterQuestions('/knowledge', '?tab=profile');
    const assetsStarters = getRouteStarterQuestions('/knowledge', '?tab=assets');
    for (const list of [kbStarters, profileStarters, assetsStarters]) {
      assert.ok(list.includes('营业执照和股东身份证放哪儿？'));
      assert.ok(list.includes('参考文档库、企业档案、资质证照库有啥区别？'));
      assert.ok(list.includes('纯图片扫描件 PDF 传知识库能检索吗？'));
    }
    assert.notStrictEqual(kbStarters[3], profileStarters[3]);
    assert.notStrictEqual(profileStarters[3], assetsStarters[3]);

    const exportStarters = getRouteStarterQuestions('/export', '');
    assert.ok(exportStarters.includes('怎么给证照自动加投标水印？'));
    assert.ok(exportStarters.includes('技术标暗标怎么防泄密？'));
    assert.ok(exportStarters.includes('证照过期被拦截怎么办？'));
    assert.ok(exportStarters.includes('导出的 Word 目录没页码怎么更新？'));

    const generateStarters = getRouteStarterQuestions('/generate', '');
    assert.ok(generateStarters.includes('怎么引用知识库和企业占位符？'));
    assert.ok(generateStarters.includes('资质业绩章怎么防止 AI 编造假数据？'));
    assert.ok(generateStarters.includes('正文怎么插入营业执照和法人身份证贴图？'));
  });

  it('normalizeAssistantActionRoute 与后端 sanitize_assistant_route 严格一致：校验 9 模块、按路径参数白名单、拦截编码穿越与碎片', () => {
    assert.strictEqual(normalizeAssistantActionRoute('/'), '/dashboard');
    assert.strictEqual(normalizeAssistantActionRoute('/dashboard'), '/dashboard');
    assert.strictEqual(normalizeAssistantActionRoute('/dashboard?tab=foo'), '/dashboard');
    assert.strictEqual(normalizeAssistantActionRoute('/news'), '/news');
    assert.strictEqual(
      normalizeAssistantActionRoute('/knowledge?tab=ASSETS&slot=Business_License&slot=dup'),
      '/knowledge?tab=assets&slot=business_license',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/knowledge?tab=kb&suggest_kb=%E5%8E%86%E5%8F%B2%E4%BC%98%E7%A7%80%E6%A0%87%E4%B9%A6%E5%BA%93'),
      '/knowledge?tab=kb&suggest_kb=%E5%8E%86%E5%8F%B2%E4%BC%98%E7%A7%80%E6%A0%87%E4%B9%A6%E5%BA%93',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/knowledge?tab=advisor'),
      '/knowledge',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/knowledge?tab=assets&slot=-invalid_slot'),
      '/knowledge?tab=assets',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/knowledge?tab=kb&suggest_kb=foo/bar'),
      '/knowledge?tab=kb',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/generate?tab=generate&drawer=supplement'),
      '/generate?tab=generate&drawer=supplement',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/generate?tab=gate&drawer=unknown'),
      '/generate',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/check?mode=PROJECT'),
      '/check?mode=project',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/format?tab=revision&mode=beautify'),
      '/format?tab=revision&mode=beautify',
    );
    assert.strictEqual(
      normalizeAssistantActionRoute('/settings?tab=llm&view=skills&unknown_key=evil'),
      '/settings?tab=llm&view=skills',
    );

    // 拦截非法路径、外部链接、协议注入、#fragment、控制字符、编码路径穿越和恶意 slot
    for (const bad of [
      '',
      'https://evil.example/phish',
      'http://127.0.0.1:8000/api/export',
      '//evil.example/knowledge',
      'javascript:alert(1)',
      'javascript%3Aalert(1)',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'data:text/html,<h1>x</h1>',
      '/dashboard#frag',
      '/knowledge?tab=assets#top',
      '/knowledge/../settings',
      '/knowledge/%2e%2e/settings',
      '/knowledge/%2E%2E/settings',
      '/knowledge?tab=assets&slot=../../etc',
      '/knowledge?tab=kb&suggest_kb=%2e%2e',
      '/knowledge?tab=kb&suggest_kb=<script>',
      '/knowledge%ZZ',
      '/\\evil.com',
      '/settings\nSet-Cookie:x=1',
      '/login',
      '/api/assistant/chat',
    ]) {
      assert.strictEqual(normalizeAssistantActionRoute(bad), '', `应拦截非法路由：${bad}`);
    }
  });

  it('parseAssistantInline 与 parseAssistantBlocks 正确解析段落、无序/有序列表、加粗与行内代码', () => {
    const inline = parseAssistantInline('可在正文插入 **营业执照** 标签 `[[证照:business_license]]` 并导出。');
    assert.deepStrictEqual(inline, [
      { type: 'text', value: '可在正文插入 ' },
      { type: 'bold', value: '营业执照' },
      { type: 'text', value: ' 标签 ' },
      { type: 'code', value: '[[证照:business_license]]' },
      { type: 'text', value: ' 并导出。' },
    ]);

    const blocks = parseAssistantBlocks(
      [
        '建议按以下步骤操作：',
        '1. 先在 **企业档案** 补全 `{{company.name}}`',
        '2、前往证照库上传原件',
        '',
        '- 暗标导出自动屏蔽企业标识',
        '- 导出后在 Word 按 `F9` 更新页码',
        '',
        '间距约为 1.5倍行距。',
      ].join('\n'),
    );

    assert.strictEqual(blocks.length, 4);
    assert.strictEqual(blocks[0].type, 'paragraph');
    assert.strictEqual(blocks[1].type, 'ol');
    assert.strictEqual(blocks[1].items.length, 2);
    assert.strictEqual(blocks[2].type, 'ul');
    assert.strictEqual(blocks[2].items.length, 2);
    assert.strictEqual(blocks[3].type, 'paragraph');
  });

  it('normalizeAdvisorActionRoute 保持向后兼容，完整保留 6 类契约 action_route 与分区兜底', () => {
    const contractRoutes = [
      '/knowledge?tab=profile',
      '/knowledge?tab=profile&section=sensitive',
      '/knowledge?tab=assets&slot=business_license',
      '/knowledge?tab=kb&suggest_kb=%E5%8E%86%E5%8F%B2%E4%BC%98%E7%A7%80%E6%A0%87%E4%B9%A6%E5%BA%93',
      '/interpret',
      '/generate?tab=generate&drawer=supplement',
    ];
    for (const r of contractRoutes) {
      assert.strictEqual(normalizeAdvisorActionRoute(r), r);
    }

    assert.strictEqual(
      normalizeAdvisorActionRoute('https://evil.example/phish', {
        target_zone: 'company_assets',
        slot_key: 'iso_9001',
      }),
      '/knowledge?tab=assets&slot=iso_9001',
    );
    assert.strictEqual(
      normalizeAdvisorActionRoute('javascript:alert(1)', {
        target_zone: 'company_profile',
        subject: '股东身份证号',
      }),
      '/knowledge?tab=profile&section=sensitive',
    );
    assert.strictEqual(
      normalizeAdvisorActionRoute('', {
        target_zone: 'project_supplement',
        subject: '本次项目招标文件补遗',
      }),
      '/interpret',
    );
    assert.strictEqual(
      normalizeAdvisorActionRoute('', {
        target_zone: 'project_supplement',
        subject: '本项目专属驻场名单补充说明',
      }),
      '/generate?tab=generate&drawer=supplement',
    );
    assert.strictEqual(
      normalizeAdvisorActionRoute('', {
        target_zone: 'forbidden_or_redact',
        subject: '内部报价底价表',
      }),
      '',
    );
  });
});

describe('证照库预览 URL、有效期计算、槽位校验与权限边界', () => {
  it('buildAssetPageUrl 正确拼接 token 与防缓存版本号', () => {
    assert.strictEqual(
      buildAssetPageUrl('http://127.0.0.1:8000/api/', 'asset-1', 2, 'tok_abc', '1700'),
      'http://127.0.0.1:8000/api/company/assets/asset-1/pages/2?token=tok_abc&v=1700',
    );
    assert.strictEqual(
      buildAssetPageUrl('/api', 'asset-1', 0, null),
      '/api/company/assets/asset-1/pages/1',
    );
  });

  it('computeExpiryStatusFromDate 与 formatExpiryMeta 准确判定过期/临期/长期/有效', () => {
    const fixedNow = new Date('2026-11-30T00:00:00Z');
    assert.deepStrictEqual(computeExpiryStatusFromDate('长期', fixedNow), {
      status: 'permanent',
      daysRemaining: null,
    });
    assert.deepStrictEqual(computeExpiryStatusFromDate('2026-11-20', fixedNow), {
      status: 'expired',
      daysRemaining: -10,
    });
    assert.deepStrictEqual(computeExpiryStatusFromDate('2026-12-15', fixedNow), {
      status: 'expiring_soon',
      daysRemaining: 15,
    });
    assert.deepStrictEqual(computeExpiryStatusFromDate('2027-06-01', fixedNow), {
      status: 'valid',
      daysRemaining: 183,
    });

    assert.strictEqual(formatExpiryMeta('expired', '2026-11-20', -10).tone, 'danger');
    assert.strictEqual(formatExpiryMeta('expiring_soon', '2026-12-15', 15).label, '剩余 15 天');
    assert.strictEqual(formatExpiryMeta('permanent', '').label, '长期有效');
    // 留空表示未填写有效期，不等同于长期有效
    assert.deepStrictEqual(computeExpiryStatusFromDate('', fixedNow), {
      status: 'unset',
      daysRemaining: null,
    });
    assert.strictEqual(formatExpiryMeta(undefined, '').label, '未填有效期');
    assert.strictEqual(formatExpiryMeta('unset', '').tone, 'warning');
  });

  it('validateCustomSlotKey 与 buildCertTag 符合后端命名契约', () => {
    assert.strictEqual(validateCustomSlotKey('software_copyright').valid, true);
    assert.strictEqual(validateCustomSlotKey('ISO-27701').normalized, 'iso-27701');
    assert.strictEqual(validateCustomSlotKey('../escape').valid, false);
    assert.strictEqual(validateCustomSlotKey('a').valid, false);
    assert.strictEqual(validateCustomSlotKey('-leading').valid, false);

    assert.strictEqual(buildCertTag('business_license'), '[[证照:business_license]]');
    assert.strictEqual(
      buildCertTag('qualification_cert', '电子与智能化二级'),
      '[[证照:qualification_cert|电子与智能化二级]]',
    );
    assert.strictEqual(isMaskedSensitiveValue('1101**********1234'), true);
    assert.strictEqual(isMaskedSensitiveValue('110101199001011234'), false);
  });

  it('兼容后端 meta/profile 响应形态并内置完整标准槽位与示例兜底', () => {
    assert.ok(FALLBACK_STANDARD_ASSET_SLOTS.some((s) => s.slot_key === 'shareholder_id' && s.sensitive && s.multi_allowed));
    assert.ok(FALLBACK_PLACEHOLDER_SPECS.some((p) => p.token === '{{shareholders.table}}' && p.sensitive));
    assert.ok(FALLBACK_ADVISOR_EXAMPLES.length >= 6);

    const slot = normalizeAssetSlotMeta({
      key: 'qualification_cert',
      name: '行业资质',
      category: 'cert',
      is_sensitive: false,
      allow_multiple: true,
    });
    assert.strictEqual(slot?.slot_key, 'qualification_cert');
    assert.strictEqual(slot?.category, '体系与行业资质');
    assert.strictEqual(slot?.multi_allowed, true);

    assert.strictEqual(
      normalizeAssetSlotMeta({ slot_key: 'legal_rep_id_front', category: 'identity', is_sensitive: true })?.category,
      '身份敏感原件',
    );
    assert.strictEqual(
      normalizeAssetSlotMeta({ slot_key: 'audit_report', category: 'finance' })?.category,
      '信用财务与完税',
    );
    assert.strictEqual(
      normalizeAssetSlotMeta({ slot_key: 'audit_report', category: 'finance' })?.sensitive,
      true,
    );
    assert.strictEqual(
      normalizeAssetSlotMeta({ slot_key: 'audit_report', category: 'finance' })?.max_pdf_pages,
      80,
    );
    assert.strictEqual(getSlotMaxPdfPages({ slot_key: 'audit_report' }), 80);
    assert.strictEqual(getSlotMaxPdfPages({ slot_key: 'qualification_cert' }), 40);
    assert.strictEqual(getSlotMaxPdfPages({ slot_key: 'business_license' }), 20);
    assert.strictEqual(validatePdfPageRangeInput('').valid, true);
    assert.deepStrictEqual(validatePdfPageRangeInput('1～6，38-40'), {
      valid: true,
      normalized: '1-6,38-40',
    });
    assert.strictEqual(validatePdfPageRangeInput('5-2').valid, false);
    assert.strictEqual(validatePdfPageRangeInput('0-3').valid, false);
    assert.strictEqual(validatePdfPageRangeInput('1-abc').valid, false);
    assert.strictEqual(
      normalizeAssetSlotMeta({ slot_key: 'other_cert', category: 'cert' })?.category,
      '其他证照',
    );

    const ph = normalizePlaceholderSpec({
      placeholder: '{{legal_rep.id_no}}',
      name: '法人身份证号',
      category: 'sensitive',
      is_sensitive: true,
    });
    assert.strictEqual(ph?.key, 'legal_rep.id_no');
    assert.strictEqual(ph?.group, 'sensitive');
    assert.strictEqual(
      normalizePlaceholderSpec({ placeholder: '{{legal_rep.name}}', category: 'rep' })?.group,
      'reps',
    );
    assert.strictEqual(
      normalizePlaceholderSpec({ placeholder: '{{shareholders.table}}', category: 'table', is_sensitive: true })?.group,
      'sensitive',
    );
    assert.strictEqual(
      normalizePlaceholderSpec({ placeholder: '{{company.phone}}', category: 'contact' })?.group,
      'basic',
    );

    assert.strictEqual(normalizeAdvisorExamples(['营业执照副本'])[0]?.query, '营业执照副本');
    assert.strictEqual(extractProfileFromResponse({ profile: { id: 'p1', name: '测试公司' } })?.id, 'p1');
    assert.strictEqual(extractProfileFromResponse({ id: 'p2', name: '直出公司' })?.id, 'p2');
    assert.strictEqual(formatBytes(1536), '1.5 KB');
  });

  it('hasCompanyPermission 在单机模式全放行、团队模式按 RBAC 权限校验', () => {
    assert.strictEqual(hasCompanyPermission(null, false, 'company.sensitive'), true);
    assert.strictEqual(hasCompanyPermission(null, true, 'company.read'), false);
    assert.strictEqual(
      hasCompanyPermission({ role: 'admin', permissions: [] }, true, 'company.sensitive'),
      true,
    );
    assert.strictEqual(
      hasCompanyPermission({ role: 'member', permissions: ['company.read'] }, true, 'company.read'),
      true,
    );
    assert.strictEqual(
      hasCompanyPermission({ role: 'member', permissions: ['company.read'] }, true, 'company.write'),
      false,
    );
    assert.strictEqual(
      hasCompanyPermission({ role: 'member', permissions: ['company.read'] }, true, 'company.sensitive'),
      false,
    );
  });
});

describe('跨阶段项目 AI 小助手双 Tab 架构（assistantContextStore / companyApi / GeneratePage / FloatingAssistant）', () => {
  it('双 Tab 智能默认选中、跨大类路由跟随、同大类手动锁定及 URL 唤起模式解析严格符合规则', () => {
    for (const r of ['/interpret', '/generate', '/check', '/format', '/export']) {
      assert.strictEqual(isProjectAssistantRoute(r), true, `${r} 应识别为项目助手路由`);
      assert.strictEqual(resolveDefaultAssistantTab(r, true), 'project', `${r} 有项目时默认定位当前项目顾问`);
      assert.strictEqual(resolveDefaultAssistantTab(r, false), 'system', `${r} 无项目时默认回退软件使用指南`);
    }
    for (const r of ['/dashboard', '/knowledge', '/settings', '/admin', '/template-filler', '/news']) {
      assert.strictEqual(isProjectAssistantRoute(r), false, `${r} 应识别为非项目系统页`);
      assert.strictEqual(resolveDefaultAssistantTab(r, true), 'system', `${r} 默认定位软件使用指南`);
      assert.strictEqual(resolveDefaultAssistantTab(r, false), 'system');
    }

    // 同大类项目流程内切换：用户主动切到软件指南后保持其选择不被打断
    assert.deepStrictEqual(
      resolveAssistantTabOnContextChange({
        currentTab: 'system',
        prevPathname: '/generate',
        nextPathname: '/export',
        prevHasProject: true,
        nextHasProject: true,
        userManuallySelected: true,
      }),
      { tab: 'system', userManuallySelected: true },
    );

    // 同大类非项目页内切换：有项目时用户主动切到项目顾问后保持其选择
    assert.deepStrictEqual(
      resolveAssistantTabOnContextChange({
        currentTab: 'project',
        prevPathname: '/knowledge',
        nextPathname: '/settings',
        prevHasProject: true,
        nextHasProject: true,
        userManuallySelected: true,
      }),
      { tab: 'project', userManuallySelected: true },
    );

    // 跨大类路由切换（项目流程 -> 非项目系统页）：智能跟随到软件使用指南并释放手动标记
    assert.deepStrictEqual(
      resolveAssistantTabOnContextChange({
        currentTab: 'project',
        prevPathname: '/generate',
        nextPathname: '/knowledge',
        prevHasProject: true,
        nextHasProject: true,
        userManuallySelected: true,
      }),
      { tab: 'system', userManuallySelected: false },
    );

    // 跨大类路由切换（非项目系统页 -> 项目流程且有项目）：智能跟随到当前项目顾问
    assert.deepStrictEqual(
      resolveAssistantTabOnContextChange({
        currentTab: 'system',
        prevPathname: '/dashboard',
        nextPathname: '/interpret',
        prevHasProject: true,
        nextHasProject: true,
        userManuallySelected: true,
      }),
      { tab: 'project', userManuallySelected: false },
    );

    // 项目页初始化后项目列表异步加载完成（未手动干预）：自动切入当前项目顾问
    assert.deepStrictEqual(
      resolveAssistantTabOnContextChange({
        currentTab: 'system',
        prevPathname: '/generate',
        nextPathname: '/generate',
        prevHasProject: false,
        nextHasProject: true,
        userManuallySelected: false,
      }),
      { tab: 'project', userManuallySelected: false },
    );

    // URL 参数 ?advisor=1 与旧链接 /knowledge?tab=advisor 强制切到软件使用指南；?assistant=1 沿用当前默认 Tab
    assert.strictEqual(resolveAssistantUrlTriggerMode('/knowledge', '?advisor=1'), 'system');
    assert.strictEqual(resolveAssistantUrlTriggerMode('/generate', '?advisor=true'), 'system');
    assert.strictEqual(resolveAssistantUrlTriggerMode('/knowledge', '?tab=advisor'), 'system');
    assert.strictEqual(resolveAssistantUrlTriggerMode('/generate', '?assistant=1'), null);
    assert.strictEqual(resolveAssistantUrlTriggerMode('/export', '?tab=advisor'), null);
  });

  it('阶段现场状态条、多元开放引导问题与原文引用位置格式化覆盖全流程', () => {
    assert.deepStrictEqual(getProjectStageBadge('/interpret', { stage: 'interpret' }), {
      stage: 'interpret',
      label: '招标文件解读',
    });
    assert.deepStrictEqual(getProjectStageBadge('/generate', { stage: 'outline' }), {
      stage: 'outline',
      label: '标书目录编排',
    });
    assert.deepStrictEqual(
      getProjectStageBadge('/generate', { stage: 'content', activeChapterTitle: '第三章 技术方案' }),
      {
        stage: 'content',
        label: '正文《第三章 技术方案》',
      },
    );
    const contentSelectedBadge = getProjectStageBadge('/generate', {
      stage: 'content',
      activeChapterTitle: '第三章 技术方案',
      selectedSubNodeCount: 2,
    });
    assert.deepStrictEqual(contentSelectedBadge, {
      stage: 'content',
      label: '正文《第三章 技术方案》（左侧已选 2 节）',
    });
    assert.strictEqual(
      formatProjectLiveContextStatus('智慧园区', '标书目录编排'),
      '《智慧园区》 · 标书目录编排',
    );
    assert.strictEqual(
      formatProjectLiveContextStatus('智慧园区', contentSelectedBadge.label),
      '《智慧园区》 · 正文《第三章 技术方案》（左侧已选 2 节）',
    );
    assert.deepStrictEqual(getProjectStageBadge('/check', {}), {
      stage: 'check',
      label: '合规审查复核',
    });
    assert.deepStrictEqual(getProjectStageBadge('/dashboard', {}), {
      stage: 'other',
      label: '全项目综合顾问',
    });

    const interpretQs = getProjectStageStarterQuestions('/interpret', { stage: 'interpret' });
    const outlineQs = getProjectStageStarterQuestions('/generate', { stage: 'outline' });
    const contentQs = getProjectStageStarterQuestions('/generate', {
      stage: 'content',
      activeChapterTitle: '第三章 技术方案',
    });
    const contentSelectedQs = getProjectStageStarterQuestions('/generate', {
      stage: 'content',
      activeChapterTitle: '第三章 技术方案',
      selectedSubNodeCount: 2,
    });
    const checkQs = getProjectStageStarterQuestions('/check', {});
    const overviewQs = getProjectStageStarterQuestions('/dashboard', {});

    // 验证涵盖“查规定 + 问原因 Why + 审对标 + 谋写法”多元开放场景
    assert.ok(interpretQs.some((q) => q.includes('废标红线') && q.includes('高分胜负手')));
    assert.ok(interpretQs.some((q) => q.includes('为什么') && q.includes('风险点')));
    assert.ok(interpretQs.some((q) => q.includes('保证金') && q.includes('质保')));

    assert.ok(outlineQs.some((q) => q.includes('为什么大纲要这样划分章节') && q.includes('得分点')));
    assert.ok(outlineQs.some((q) => q.includes('小节名称为什么叫这个')));
    assert.ok(outlineQs.some((q) => q.includes('遗漏') || q.includes('可加分')));

    assert.ok(contentQs.some((q) => q.includes('评分要求') && q.includes('空洞')));
    assert.ok(contentQs.some((q) => q.includes('【待补】')));
    assert.ok(contentQs.some((q) => q.includes('亮点写法') || q.includes('量化对比表')));
    assert.ok(contentSelectedQs.some((q) => q.includes('左侧勾选的小节')));

    assert.ok(checkQs.some((q) => q.includes('偏离') && q.includes('哪一页')));
    assert.ok(checkQs.some((q) => q.includes('分册装订') && q.includes('暗标格式')));
    assert.ok(overviewQs.length >= 3);

    assert.strictEqual(
      formatCitationLocation({ file_name: '招标文件.pdf', page: 18, line_start: 42, quote: '原文' }),
      '招标文件.pdf · 第 18 页 · 第 42 行',
    );
    assert.strictEqual(
      formatCitationLocation({ section_or_doc: '第四章 采购需求', page: 9, quote: '原文' }),
      '第四章 采购需求 · 第 9 页',
    );
  });

  it('serializeOutlineNodesForAssistant 完整保留大纲 12 项溯源依据属性不丢失', () => {
    const serialized = serializeOutlineNodesForAssistant([
      {
        id: 'ch_3',
        title: '第三章 技术方案',
        level: 1,
        chapter_type: 'tech',
        description: '响应核心技术评分点与总体架构需求',
        target_words: 3500,
        format_locked: true,
        is_volume: false,
        attachment_code: '附件3',
        score_mapping: [{ sp_id: 'SP-2', score: 8 }, '系统架构设计'],
        req_mapping: [{ req_id: 'REQ-1', marker: '★', clause_no: '3.2.1' }],
        children: [
          {
            id: 'node_3_1',
            title: '3.1 总体架构设计',
            level: 2,
            chapter_type: 'tech',
            description: '展示高可用双活架构',
            target_words: 1200,
            score_mapping: ['SP-2'],
            children: [],
          },
        ],
      },
    ]);

    assert.strictEqual(serialized.length, 1);
    const root = serialized[0];
    assert.strictEqual(root.id, 'ch_3');
    assert.strictEqual(root.title, '第三章 技术方案');
    assert.strictEqual(root.level, 1);
    assert.strictEqual(root.chapter_type, 'tech');
    assert.strictEqual(root.description, '响应核心技术评分点与总体架构需求');
    assert.strictEqual(root.target_words, 3500);
    assert.strictEqual(root.format_locked, true);
    assert.strictEqual(root.is_volume, false);
    assert.strictEqual(root.attachment_code, '附件3');
    assert.deepStrictEqual(root.score_mapping, [{ sp_id: 'SP-2', score: 8 }, '系统架构设计']);
    assert.deepStrictEqual(root.req_mapping, [{ req_id: 'REQ-1', marker: '★', clause_no: '3.2.1' }]);
    const children = root.children as Array<Record<string, unknown>>;
    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].id, 'node_3_1');
    assert.deepStrictEqual(children[0].score_mapping, ['SP-2']);
  });

  it('assistantContextStore 仅内存态读写（不写 localStorage），支持 selectedSubNodeIds / chapterSupplement 与完整重置', () => {
    const storeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/stores/assistantContextStore.ts'),
      'utf-8',
    );
    assert.strictEqual(storeSrc.includes('localStorage.'), false);
    assert.strictEqual(storeSrc.includes('zustand/middleware'), false);
    assert.strictEqual(storeSrc.includes('persist('), false);

    useAssistantContextStore.getState().resetAssistantContext();
    useAssistantContextStore.getState().setAssistantContext({
      projectId: 'proj_1',
      stage: 'content',
      hasInterpretResult: true,
      parsedDocCount: 2,
      activeChapterId: 'ch_3',
      activeChapterTitle: '第三章 技术方案',
      liveOutlineNodes: [{ id: 'ch_3', title: '第三章 技术方案', level: 1, children: [] }],
      liveChapterContent: '## 3.1 总体架构\n双活部署方案。',
      selectedSubNodeIds: ['node_3_1', 'node_3_2'],
      chapterSupplement: '本项目配备 5 名持证驻场工程师，7×24 响应。',
    });

    const snap = useAssistantContextStore.getState();
    assert.strictEqual(snap.projectId, 'proj_1');
    assert.strictEqual(snap.stage, 'content');
    assert.strictEqual(snap.hasInterpretResult, true);
    assert.strictEqual(snap.parsedDocCount, 2);
    assert.strictEqual(snap.activeChapterId, 'ch_3');
    assert.strictEqual(snap.activeChapterTitle, '第三章 技术方案');
    assert.strictEqual(snap.liveOutlineNodes.length, 1);
    assert.ok(snap.liveChapterContent.includes('双活部署方案'));
    assert.deepStrictEqual(snap.selectedSubNodeIds, ['node_3_1', 'node_3_2']);
    assert.ok(snap.chapterSupplement.includes('5 名持证驻场工程师'));

    useAssistantContextStore.getState().resetAssistantContext();
    const cleared = useAssistantContextStore.getState();
    assert.strictEqual(cleared.stage, 'other');
    assert.strictEqual(cleared.activeChapterId, '');
    assert.strictEqual(cleared.liveOutlineNodes.length, 0);
    assert.deepStrictEqual(cleared.selectedSubNodeIds, []);
    assert.strictEqual(cleared.chapterSupplement, '');
  });

  it('companyApi、GeneratePage 与 FloatingAssistant 完整对接双 Tab 隔离、契约字段透传与原文核验展示', () => {
    const companyApiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/services/companyApi.ts'),
      'utf-8',
    );
    assert.ok(companyApiSrc.includes('projectAssistantChat:'));
    assert.ok(companyApiSrc.includes('/assistant/project-chat/${encodeURIComponent(projectId)}'));
    assert.ok(companyApiSrc.includes('selected_sub_node_ids: payload.selected_sub_node_ids ?? []'));
    assert.ok(companyApiSrc.includes('current_chapter_supplement: payload.current_chapter_supplement ?? \'\''));
    assert.ok(companyApiSrc.includes('getProjectAssistantHistory:'));
    assert.ok(companyApiSrc.includes('/assistant/project-history/${encodeURIComponent(projectId)}'));
    assert.ok(companyApiSrc.includes('clearProjectAssistantHistory:'));

    const generateSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/pages/GeneratePage.tsx'),
      'utf-8',
    );
    assert.ok(generateSrc.includes('serializeOutlineNodesForAssistant(outlineNodes)'));
    assert.ok(generateSrc.includes('selectedSubNodeIds: activeSection === \'generate\' ? validTargetSubNodeIds : []'));
    assert.ok(generateSrc.includes('chapterSupplement: activeSection === \'generate\' ? chapterSupplement : \'\''));

    const assistantSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/components/company/FloatingAssistant.tsx'),
      'utf-8',
    );
    // 1) 双 Tab 切换组件与两个明确页签
    assert.ok(assistantSrc.includes('<Tabs'));
    assert.ok(assistantSrc.includes('当前项目顾问'));
    assert.ok(assistantSrc.includes('软件使用指南'));
    assert.ok(assistantSrc.includes('resolveDefaultAssistantTab'));
    assert.ok(assistantSrc.includes('resolveAssistantTabOnContextChange'));
    assert.ok(assistantSrc.includes('resolveAssistantUrlTriggerMode'));
    assert.ok(assistantSrc.includes('formatProjectLiveContextStatus'));

    // 2) 无项目时的友好空态与工作台跳转
    assert.ok(assistantSrc.includes('尚未选中投标项目'));
    assert.ok(assistantSrc.includes('前往工作台选择项目'));
    assert.ok(assistantSrc.includes("handleActionNavigate('/dashboard')"));

    // 3) 双 Tab 独立消息流、独立滚动容器、独立加载/错误/请求序与独立清空
    assert.ok(assistantSrc.includes('projectMessages'));
    assert.ok(assistantSrc.includes('generalMessages'));
    assert.ok(assistantSrc.includes('projectMessagesEndRef'));
    assert.ok(assistantSrc.includes('generalMessagesEndRef'));
    assert.ok(assistantSrc.includes('loadingByTab'));
    assert.ok(assistantSrc.includes('errorByTab'));
    assert.ok(assistantSrc.includes('pendingRetryByTab'));
    assert.ok(assistantSrc.includes('requestSeqByTabRef'));
    assert.ok(assistantSrc.includes('aria-label="当前项目顾问对话"'));
    assert.ok(assistantSrc.includes('aria-label="软件使用指南对话"'));

    // 4) 项目顾问新字段透传与原文引用核验展示
    assert.ok(assistantSrc.includes('useAppStore'));
    assert.ok(assistantSrc.includes('useAssistantContextStore'));
    assert.ok(assistantSrc.includes('companyApi.projectAssistantChat'));
    assert.ok(assistantSrc.includes('selected_sub_node_ids: payload.selectedSubNodeIds'));
    assert.ok(assistantSrc.includes('current_chapter_supplement: payload.chapterSupplement'));
    assert.ok(assistantSrc.includes('companyApi.getProjectAssistantHistory'));
    assert.ok(assistantSrc.includes('companyApi.clearProjectAssistantHistory'));
    assert.ok(assistantSrc.includes('companyApi.assistantChat'));
    assert.ok(assistantSrc.includes('招标原文引用片段'));
    assert.ok(assistantSrc.includes('原文已核验'));
    assert.ok(assistantSrc.includes('未完全匹配原文'));
    assert.ok(assistantSrc.includes('自由提问：标书要求、为什么这样生成大纲/小节命名依据、当前正文对标诊断...'));
    assert.ok(assistantSrc.includes('询问软件功能用法、操作步骤或企业资料放哪个库...'));
  });
});
