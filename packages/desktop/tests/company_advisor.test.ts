import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildAssetPageUrl,
  buildCertTag,
  buildKnowledgeUrl,
  computeExpiryStatusFromDate,
  extractLocalFileProbeMeta,
  extractProfileFromResponse,
  FALLBACK_ADVISOR_EXAMPLES,
  FALLBACK_PLACEHOLDER_SPECS,
  FALLBACK_STANDARD_ASSET_SLOTS,
  formatBytes,
  formatExpiryMeta,
  hasCompanyPermission,
  isMaskedSensitiveValue,
  normalizeAdvisorActionRoute,
  normalizeAdvisorExamples,
  normalizeAssetSlotMeta,
  normalizePlaceholderSpec,
  parseKnowledgeSearchParams,
  validateCustomSlotKey,
} from '../renderer/src/components/company/companyHelpers';

describe('KnowledgePage URL 路由与参数解析', () => {
  it('默认或非法 tab 回退为 kb', () => {
    assert.deepStrictEqual(parseKnowledgeSearchParams(''), {
      tab: 'kb',
      slot: '',
      section: '',
      suggestKb: '',
    });
    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=unknown&slot=business_license'), {
      tab: 'kb',
      slot: 'business_license',
      section: '',
      suggestKb: '',
    });
  });

  it('正确解析 profile/assets/kb/advisor 及其全部联动参数', () => {
    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=profile&section=sensitive'), {
      tab: 'profile',
      slot: '',
      section: 'sensitive',
      suggestKb: '',
    });

    assert.deepStrictEqual(parseKnowledgeSearchParams('?tab=assets&slot=shareholder_id'), {
      tab: 'assets',
      slot: 'shareholder_id',
      section: '',
      suggestKb: '',
    });

    const kbUrl = buildKnowledgeUrl({ tab: 'kb', suggestKb: '历史优秀标书库' });
    const parsedKb = parseKnowledgeSearchParams(kbUrl.split('?')[1]);
    assert.strictEqual(parsedKb.tab, 'kb');
    assert.strictEqual(parsedKb.suggestKb, '历史优秀标书库');

    assert.strictEqual(parseKnowledgeSearchParams('?tab=advisor').tab, 'advisor');
  });
});

describe('PlacementAdvisor 本地文件探测与一键跳转路由', () => {
  it('仅读取本地 file.name / file.size 元数据，绝不读取文件字节内容', () => {
    const poisonFile = {
      name: '股东张三身份证扫描件.PDF',
      size: 2_048_576,
      type: 'application/pdf',
      arrayBuffer() {
        throw new Error('严禁读取文件 arrayBuffer');
      },
      text() {
        throw new Error('严禁读取文件 text');
      },
      stream() {
        throw new Error('严禁读取文件 stream');
      },
    };

    const meta = extractLocalFileProbeMeta(poisonFile);
    assert.deepStrictEqual(meta, {
      filename: '股东张三身份证扫描件.PDF',
      file_ext: '.pdf',
      file_size: 2_048_576,
      is_scanned_hint: true,
    });
  });

  it('准确区分图片扫描件、可编辑 Word/Excel 文档与普通 PDF', () => {
    assert.strictEqual(
      extractLocalFileProbeMeta({ name: '营业执照.jpg', size: 120_000 }).is_scanned_hint,
      true,
    );
    assert.strictEqual(
      extractLocalFileProbeMeta({ name: '2025智慧校园中标技术标.docx', size: 840_000 }).is_scanned_hint,
      false,
    );
    assert.strictEqual(
      extractLocalFileProbeMeta({ name: '产品白皮书.pdf', size: 5_000_000 }).is_scanned_hint,
      null,
    );
    assert.deepStrictEqual(extractLocalFileProbeMeta({ name: 'README', size: -10 }), {
      filename: 'README',
      file_ext: '',
      file_size: 0,
      is_scanned_hint: null,
    });
  });

  it('PlacementAdvisorPanel 源码不含 FileReader / arrayBuffer / FormData 上传字节逻辑', () => {
    const panelPath = path.resolve(
      process.cwd(),
      'renderer/src/components/company/PlacementAdvisorPanel.tsx',
    );
    const source = fs.readFileSync(panelPath, 'utf-8');
    assert.strictEqual(source.includes('FileReader'), false);
    assert.strictEqual(source.includes('.arrayBuffer('), false);
    assert.strictEqual(source.includes('.text('), false);
    assert.strictEqual(source.includes('new FormData('), false);
  });

  it('完整保留 6 类契约 action_route，并拦截外链协议与按分区确定性兜底', () => {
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

    assert.strictEqual(formatExpiryMeta('expired', '2026-11-20', -10).badgeClass, 'bm-badge-danger');
    assert.strictEqual(formatExpiryMeta('expiring_soon', '2026-12-15', 15).label, '剩余 15 天');
    assert.strictEqual(formatExpiryMeta('permanent', '').label, '长期有效');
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
      hasCompanyPermission({ role: 'writer', permissions: ['company.read'] }, true, 'company.read'),
      true,
    );
    assert.strictEqual(
      hasCompanyPermission({ role: 'writer', permissions: ['company.read'] }, true, 'company.write'),
      false,
    );
    assert.strictEqual(
      hasCompanyPermission({ role: 'writer', permissions: ['company.read'] }, true, 'company.sensitive'),
      false,
    );
  });
});
