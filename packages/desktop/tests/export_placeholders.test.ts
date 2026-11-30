import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyProfileToCover,
  buildExportQueryString,
  buildKnowledgeJumpRoute,
  CERT_QUICK_INSERT_ITEMS,
  COMPANY_QUICK_INSERT_ITEMS,
  getDefaultWatermarkText,
  insertSnippetAtCursor,
  isExpiredCertGateBlocking,
  isSensitivePlaceholderKey,
  matchStandaloneCertLine,
  matchStandaloneShareholdersTableLine,
  parseInlineRichTokens,
  resolveCertSlotJumpKey,
  type BidCoverConfig,
  type CompanyProfileSummary,
  type ExportReadinessReport,
} from '../renderer/src/services/api';

function makeReadiness(overrides: Partial<ExportReadinessReport> = {}): ExportReadinessReport {
  return {
    project_id: 'proj-1',
    template: '通用标准标书',
    is_dark_bid: false,
    profile_id: 'prof-1',
    profile_name: '星辰科技有限公司',
    can_export_cleanly: true,
    has_blocking_expired_certs: false,
    referenced_placeholders: [],
    missing_profile_fields: [],
    referenced_cert_slots: [],
    missing_certificates: [],
    expired_certificates: [],
    expiring_soon_certificates: [],
    dark_bid_guard: {
      active: false,
      blocked_placeholder_count: 0,
      blocked_cert_count: 0,
      literal_leaks: [],
    },
    ...overrides,
  };
}

describe('parseInlineRichTokens & standalone placeholder matchers', () => {
  it('正确解析粗体、待补标记、企业占位符与证照标签', () => {
    const line =
      '投标人 **{{company.name}}**（信用代码：{{ company.credit_code }}），法人身份证 {{legal_rep.id_no}}，附件 [[证照:business_license]] 与 【待补：项目经理电话】';
    const tokens = parseInlineRichTokens(line);

    assert.ok(tokens.some((t) => t.type === 'company_placeholder' && t.key === 'company.credit_code' && !t.sensitive));
    assert.ok(tokens.some((t) => t.type === 'company_placeholder' && t.key === 'legal_rep.id_no' && t.sensitive));
    assert.ok(
      tokens.some(
        (t) =>
          t.type === 'cert_tag' &&
          t.slotKey === 'business_license' &&
          t.label === '营业执照' &&
          !t.sensitive,
      ),
    );
    assert.ok(tokens.some((t) => t.type === 'todo' && t.raw === '【待补：项目经理电话】'));
  });

  it('兼容全角冒号、多证照关键词过滤和自定义图题注', () => {
    const standalone = matchStandaloneCertLine('[[证照：qualification_cert:等保三级|信息系统安全等级保护备案证明]]');
    assert.ok(standalone);
    assert.strictEqual(standalone.slotKey, 'qualification_cert');
    assert.strictEqual(standalone.keyword, '等保三级');
    assert.strictEqual(standalone.caption, '信息系统安全等级保护备案证明');
    assert.strictEqual(standalone.label, '行业资质证书');
    assert.strictEqual(standalone.sensitive, false);

    const sensitiveCert = matchStandaloneCertLine('[[证照:legal_rep_id_card]]');
    assert.ok(sensitiveCert);
    assert.strictEqual(sensitiveCert.sensitive, true);

    assert.strictEqual(matchStandaloneCertLine('详见 [[证照:business_license]] 附件'), null);
  });

  it('正确识别独占一行的股东表格占位符', () => {
    assert.strictEqual(matchStandaloneShareholdersTableLine('{{shareholders.table}}'), true);
    assert.strictEqual(matchStandaloneShareholdersTableLine('  {{ shareholders.table }}  '), true);
    assert.strictEqual(matchStandaloneShareholdersTableLine('股东表如下：{{shareholders.table}}'), false);
  });

  it('快捷插入菜单包含全部核心占位符与证照标签并可被完整解析', () => {
    const companySnippets = new Set(COMPANY_QUICK_INSERT_ITEMS.map((i) => i.snippet));
    for (const required of [
      '{{company.name}}',
      '{{company.credit_code}}',
      '{{legal_rep.name}}',
      '{{legal_rep.id_no}}',
      '{{shareholders.table}}',
    ]) {
      assert.ok(companySnippets.has(required), `缺少企业字段快捷项：${required}`);
    }

    const certSnippets = new Set(CERT_QUICK_INSERT_ITEMS.map((i) => i.snippet));
    for (const required of [
      '[[证照:business_license]]',
      '[[证照:legal_rep_id_card]]',
      '[[证照:shareholder_id]]',
      '[[证照:iso_9001]]',
      '[[证照:qualification_cert]]',
    ]) {
      assert.ok(certSnippets.has(required), `缺少证照快捷项：${required}`);
    }

    for (const item of COMPANY_QUICK_INSERT_ITEMS) {
      const tokens = parseInlineRichTokens(item.snippet);
      assert.strictEqual(tokens.length, 1);
      assert.strictEqual(tokens[0].type, 'company_placeholder');
    }
    for (const item of CERT_QUICK_INSERT_ITEMS) {
      const parsed = matchStandaloneCertLine(item.snippet);
      assert.ok(parsed, `证照快捷项解析失败：${item.snippet}`);
    }
  });
});

describe('insertSnippetAtCursor', () => {
  it('行内字段在选区替换并精准返回新光标位置', () => {
    const res = insertSnippetAtCursor('投标人：待填（盖章）', '{{company.name}}', 4, 6);
    assert.strictEqual(res.nextContent, '投标人：{{company.name}}（盖章）');
    assert.strictEqual(res.cursorPos, 4 + '{{company.name}}'.length);
  });

  it('块级标签插入段落中间时自动补齐换行且不重复换行', () => {
    const mid = insertSnippetAtCursor('第一段第二段', '[[证照:business_license]]', 3, 3, { blockLine: true });
    assert.strictEqual(mid.nextContent, '第一段\n[[证照:business_license]]\n第二段');

    const alreadyNewline = insertSnippetAtCursor('第一段\n\n第二段', '{{shareholders.table}}', 4, 4, {
      blockLine: true,
    });
    assert.strictEqual(alreadyNewline.nextContent, '第一段\n{{shareholders.table}}\n第二段');
  });
});

describe('Export helpers: watermark, query string, cover autofill, jump routes & expired-cert gate', () => {
  it('默认水印文案按项目名生成并在空值时优雅回退', () => {
    assert.strictEqual(
      getDefaultWatermarkText('智慧政务云平台采购项目'),
      '仅供《智慧政务云平台采购项目》投标使用，他用无效',
    );
    assert.strictEqual(getDefaultWatermarkText('   '), '仅供《本项目》投标使用，他用无效');
  });

  it('导出查询参数兼容旧调用并正确序列化企业档案、水印与过期放行开关', () => {
    const basic = new URLSearchParams(
      buildExportQueryString({ template: '通用标准标书', copy_type: '正本' }),
    );
    assert.strictEqual(basic.get('template'), '通用标准标书');
    assert.strictEqual(basic.get('copy_type'), '正本');
    assert.strictEqual(basic.get('company_profile_id'), null);
    assert.strictEqual(basic.get('allow_expired_certs'), null);

    const full = new URLSearchParams(
      buildExportQueryString({
        template: '政府采购标书',
        copy_type: '副本',
        include_pdf: true,
        company_profile_id: 'prof-88',
        enable_watermark: true,
        watermark_text: '仅供《测试项目》投标使用，他用无效',
        allow_expired_certs: true,
      }),
    );
    assert.strictEqual(full.get('include_pdf'), 'true');
    assert.strictEqual(full.get('company_profile_id'), 'prof-88');
    assert.strictEqual(full.get('enable_watermark'), 'true');
    assert.strictEqual(full.get('watermark_text'), '仅供《测试项目》投标使用，他用无效');
    assert.strictEqual(full.get('allow_expired_certs'), 'true');
  });

  it('一键回填封面在同公司保留手动项、切换不同公司时清除旧公司残留代表', () => {
    const current: BidCoverConfig = {
      bidder_name: '甲公司',
      legal_rep: '张甲',
      authorized_rep: '李甲',
      project_code: 'ZB-2026-01',
      lot_no: '第01包',
      bid_date: '2026年11月30日',
      copy_type: '正本',
    };
    const sameCompanyIncomplete: CompanyProfileSummary = {
      id: 'p1',
      name: '甲公司',
      legal_rep_name: '张甲新',
      authorized_rep_name: '',
    };
    const sameFilled = applyProfileToCover(current, sameCompanyIncomplete);
    assert.strictEqual(sameFilled.bidder_name, '甲公司');
    assert.strictEqual(sameFilled.legal_rep, '张甲新');
    assert.strictEqual(sameFilled.authorized_rep, '李甲');
    assert.strictEqual(sameFilled.project_code, 'ZB-2026-01');

    const anotherCompany: CompanyProfileSummary = {
      id: 'p2',
      name: '乙科技有限公司',
      legal_rep_name: '王乙',
      authorized_rep_name: '',
    };
    const switched = applyProfileToCover(current, anotherCompany);
    assert.strictEqual(switched.bidder_name, '乙科技有限公司');
    assert.strictEqual(switched.legal_rep, '王乙');
    assert.strictEqual(switched.authorized_rep, '');
    assert.strictEqual(switched.lot_no, '第01包');
  });

  it('证照跳转路由自动标准化复合别名并区分敏感档案分区', () => {
    assert.strictEqual(resolveCertSlotJumpKey('legal_rep_id_card'), 'legal_rep_id_front');
    assert.strictEqual(resolveCertSlotJumpKey('authorized_rep_id_card'), 'authorized_rep_id_front');
    assert.strictEqual(resolveCertSlotJumpKey('qualification_cert:等保三级'), 'qualification_cert');

    assert.strictEqual(
      buildKnowledgeJumpRoute('assets', 'business_license'),
      '/knowledge?tab=assets&slot=business_license',
    );
    assert.strictEqual(
      buildKnowledgeJumpRoute('assets', 'legal_rep_id_card'),
      '/knowledge?tab=assets&slot=legal_rep_id_front',
    );
    assert.strictEqual(buildKnowledgeJumpRoute('profile'), '/knowledge?tab=profile');
    assert.strictEqual(
      buildKnowledgeJumpRoute('profile_sensitive'),
      '/knowledge?tab=profile&section=sensitive',
    );
    assert.strictEqual(buildKnowledgeJumpRoute('advisor'), '/knowledge?tab=advisor');

    assert.strictEqual(isSensitivePlaceholderKey('{{legal_rep.id_no}}'), true);
    assert.strictEqual(isSensitivePlaceholderKey('{{shareholders.table}}'), true);
    assert.strictEqual(isSensitivePlaceholderKey('{{company.name}}'), false);
  });

  it('过期证照门禁在非暗标模式阻断导出、勾选放行后解锁、暗标模式不阻断', () => {
    const blockedReport = makeReadiness({ has_blocking_expired_certs: true, is_dark_bid: false });
    assert.strictEqual(isExpiredCertGateBlocking(blockedReport, false), true);
    assert.strictEqual(isExpiredCertGateBlocking(blockedReport, true), false);

    const darkBidReport = makeReadiness({ has_blocking_expired_certs: true, is_dark_bid: true });
    assert.strictEqual(isExpiredCertGateBlocking(darkBidReport, false), false);

    const cleanReport = makeReadiness({ has_blocking_expired_certs: false });
    assert.strictEqual(isExpiredCertGateBlocking(cleanReport, false), false);
    assert.strictEqual(isExpiredCertGateBlocking(null, false), false);
  });
});
