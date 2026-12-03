import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  REFILL_INSTRUCTION_PRESETS,
  buildCurrentValuesForRefill,
  extractIterativeVersionState,
  formatVersionTimestamp,
  getCurrentVersionMeta,
  getSourceBadgeMeta,
  getVersionSourceMeta,
  pruneSelectedFieldIds,
  reconcileEditedValuesAfterRefill,
  resolveVersionChangedLabels,
  selectVisibleFieldIds,
  sortVersionsNewestFirst,
  toggleSelectedFieldId,
  type TemplateFillIterativeResponse,
  type TemplateFillVersion,
} from '../renderer/src/utils/templateFiller';
import type { TemplateFillField } from '../renderer/src/services/api';

const BASE_FIELDS: TemplateFillField[] = [
  {
    field_id: 'f_001',
    location: '正文第2段',
    section_type: 'paragraph_blank',
    label: '项目名称',
    filled_value: '智慧政务云平台一期',
    status: 'filled',
    source: '人工编辑',
  },
  {
    field_id: 'f_002',
    location: '表格2 · 第2行第4列',
    section_type: 'table_row',
    label: '并发处理能力 - 我方响应',
    filled_value: '支持50000并发连接，延迟小于15ms',
    status: 'filled',
    source: '知识库',
  },
  {
    field_id: 'f_003',
    location: '表格2 · 第3行第4列',
    section_type: 'table_row',
    label: '售后服务响应时间 - 我方响应',
    filled_value: '',
    status: 'unfilled',
    source: '',
  },
];

const SAMPLE_VERSIONS: TemplateFillVersion[] = [
  {
    version_id: 'v1_aaa11111',
    version_no: 1,
    source: 'initial',
    note: '初始智能填充（已补充 1/3 项）',
    changed_field_ids: ['f_002'],
    changed_field_labels: ['并发处理能力 - 我方响应'],
    values_snapshot: {
      f_001: '',
      f_002: '支持50000并发连接，延迟小于15ms',
      f_003: '',
    },
    filled_count: 1,
    total_fields: 3,
    created_at: '2026-12-03T10:00:00',
  },
  {
    version_id: 'v2_bbb22222',
    version_no: 2,
    source: 'manual_edit',
    note: '人工编辑 1 项：项目名称',
    changed_field_ids: ['f_001'],
    values_snapshot: {
      f_001: '智慧政务云平台一期',
      f_002: '支持50000并发连接，延迟小于15ms',
      f_003: '',
    },
    filled_count: 2,
    total_fields: 3,
    created_at: '2026-12-03T10:05:12',
  },
  {
    version_id: 'v3_ccc33333',
    version_no: 3,
    source: 'ai_refill',
    note: 'AI 定向优化 1 项：并发处理能力 - 我方响应（指令：精简至30字以内）',
    changed_field_ids: ['f_002'],
    changed_field_labels: ['并发处理能力 - 我方响应'],
    values_snapshot: {
      f_001: '智慧政务云平台一期',
      f_002: '支持5万并发（延迟<15ms）',
      f_003: '',
    },
    filled_count: 2,
    total_fields: 3,
    created_at: '2026-12-03T10:09:45',
  },
];

describe('需求书填充 C4：定向 AI 重填状态合并与勾选辅助逻辑', () => {
  it('buildCurrentValuesForRefill 仅提取相对服务端发生修改的未保存值以同步锁定', () => {
    const currentValues = buildCurrentValuesForRefill(BASE_FIELDS, {
      f_001: '智慧政务云平台一期（手改待锁）',
      f_002: '支持50000并发连接，延迟小于15ms', // 与服务端一致，忽略
      f_003: '7×24小时响应',
      f_stale: '不存在字段',
    });
    assert.deepStrictEqual(currentValues, {
      f_001: '智慧政务云平台一期（手改待锁）',
      f_003: '7×24小时响应',
    });
  });

  it('reconcileEditedValuesAfterRefill 清理已重填与已同步锁定项，并保留并发新编辑项', () => {
    const serverNextFields: TemplateFillField[] = [
      { ...BASE_FIELDS[0], filled_value: '智慧政务云平台一期（手改待锁）', source: '人工编辑' },
      { ...BASE_FIELDS[1], filled_value: '支持5万并发，具备等保三级资质', source: 'AI定向优化' },
      { ...BASE_FIELDS[2], filled_value: '', status: 'unfilled', source: '' },
    ];
    // 假设请求发起后用户在等待期间又手敲了 f_003，但 f_001 已被后端同步锁定，f_002 已被 AI 重填
    const reconciled = reconcileEditedValuesAfterRefill(
      {
        f_001: '智慧政务云平台一期（手改待锁）',
        f_002: '旧的草稿值',
        f_003: '用户在AI请求期间新敲的内容',
      },
      serverNextFields,
      ['f_002'],
    );
    assert.deepStrictEqual(reconciled, {
      f_003: '用户在AI请求期间新敲的内容',
    });
  });

  it('toggleSelectedFieldId / selectVisibleFieldIds / pruneSelectedFieldIds 行为准确', () => {
    let selected = toggleSelectedFieldId([], 'f_001');
    assert.deepStrictEqual(selected, ['f_001']);
    selected = toggleSelectedFieldId(selected, 'f_001', true); // 幂等
    assert.deepStrictEqual(selected, ['f_001']);
    selected = toggleSelectedFieldId(selected, 'f_002', true);
    assert.deepStrictEqual(selected, ['f_001', 'f_002']);
    selected = toggleSelectedFieldId(selected, 'f_001', false);
    assert.deepStrictEqual(selected, ['f_002']);

    // 批量新增、移除与替换
    assert.deepStrictEqual(
      selectVisibleFieldIds(['f_002'], [BASE_FIELDS[0], BASE_FIELDS[2]], 'add'),
      ['f_002', 'f_001', 'f_003'],
    );
    assert.deepStrictEqual(
      selectVisibleFieldIds(['f_001', 'f_002', 'f_003'], [BASE_FIELDS[0], BASE_FIELDS[2]], 'remove'),
      ['f_002'],
    );
    assert.deepStrictEqual(
      selectVisibleFieldIds(['f_001'], [BASE_FIELDS[2]], 'replace'),
      ['f_003'],
    );

    // 剔除失效 ID
    assert.deepStrictEqual(
      pruneSelectedFieldIds(['f_001', 'f_999', 'f_003'], BASE_FIELDS),
      ['f_001', 'f_003'],
    );
  });

  it('来源徽章与快捷指令预设正确映射', () => {
    assert.strictEqual(getSourceBadgeMeta('AI定向优化').variant, 'violet');
    assert.strictEqual(getSourceBadgeMeta('AI定向优化（本地规则）').variant, 'violet');
    assert.ok(REFILL_INSTRUCTION_PRESETS.length >= 3);
  });
});

describe('需求书填充 C4：版本栈排序、当前轮解析与展示辅助逻辑', () => {
  it('sortVersionsNewestFirst 按 version_no 倒序且不修改原数组', () => {
    const sorted = sortVersionsNewestFirst(SAMPLE_VERSIONS);
    assert.deepStrictEqual(
      sorted.map((v) => v.version_no),
      [3, 2, 1],
    );
    // 原数组顺序未变
    assert.deepStrictEqual(
      SAMPLE_VERSIONS.map((v) => v.version_no),
      [1, 2, 3],
    );
  });

  it('getCurrentVersionMeta 与 extractIterativeVersionState 准确识别当前激活轮次（含回退后指针）', () => {
    // 模拟回退到 v2：最新版本是 v3，但当前指针停留在 v2
    const resp: TemplateFillIterativeResponse = {
      session_id: 'tf_0123456789abcdef',
      original_filename: '需求书.docx',
      output_filename: '需求书_已填充.docx',
      summary: { total_fields: 3, filled_count: 2, unfilled_count: 1 },
      fields: BASE_FIELDS,
      current_version_id: 'v2_bbb22222',
      current_version_no: 2,
      version_count: 3,
      versions: SAMPLE_VERSIONS,
    };
    const state = extractIterativeVersionState(resp);
    assert.strictEqual(state.currentVersionId, 'v2_bbb22222');
    assert.strictEqual(state.currentVersionNo, 2);
    assert.strictEqual(state.versions.length, 3);

    // 缺省 currentVersionId 时回退到最高 version_no
    const fallbackMeta = getCurrentVersionMeta(SAMPLE_VERSIONS, '', undefined);
    assert.strictEqual(fallbackMeta.versionId, 'v3_ccc33333');
    assert.strictEqual(fallbackMeta.versionNo, 3);
    assert.strictEqual(fallbackMeta.totalCount, 3);

    // 空版本列表时兜底返回第 1 轮
    const emptyMeta = getCurrentVersionMeta([], '', undefined);
    assert.strictEqual(emptyMeta.versionNo, 1);
    assert.strictEqual(emptyMeta.totalCount, 0);
  });

  it('resolveVersionChangedLabels / getVersionSourceMeta / formatVersionTimestamp 正确格式化', () => {
    // v1 自带 changed_field_labels，优先采用
    assert.deepStrictEqual(
      resolveVersionChangedLabels(SAMPLE_VERSIONS[0], BASE_FIELDS),
      ['并发处理能力 - 我方响应'],
    );
    // v2 缺失 changed_field_labels，自动回退按 fields 映射
    assert.deepStrictEqual(
      resolveVersionChangedLabels(SAMPLE_VERSIONS[1], BASE_FIELDS),
      ['项目名称'],
    );

    assert.deepStrictEqual(getVersionSourceMeta('initial'), {
      label: '初始填充',
      variant: 'primary',
    });
    assert.deepStrictEqual(getVersionSourceMeta('manual_edit'), {
      label: '人工编辑',
      variant: 'teal',
    });
    assert.deepStrictEqual(getVersionSourceMeta('ai_refill'), {
      label: 'AI 定向优化',
      variant: 'violet',
    });

    assert.strictEqual(formatVersionTimestamp('2026-12-03T10:05:12'), '12-03 10:05:12');
    assert.strictEqual(formatVersionTimestamp(''), '');
  });
});

describe('需求书填充 C4：TemplateFillerPage 前端交互与接口契约静态校验', () => {
  const rendererSrc = path.resolve(process.cwd(), 'renderer/src');
  const pageSrc = fs.readFileSync(path.join(rendererSrc, 'pages/TemplateFillerPage.tsx'), 'utf8');

  it('直接通过默认导入 api 调用新增定向重填与版本历史接口，且完整提供单项/批量优化与编辑历史回退入口', () => {
    for (const token of [
      "import api, {",
      "'/template-filler/refill-fields'",
      '/template-filler/sessions/',
      '/versions',
      '/restore',
      'AI 单项优化',
      'AI 定向重填所选字段（锁定其余项）',
      '编辑历史（第',
      '回退到此轮',
      'SheetContent',
      'buildCurrentValuesForRefill',
      'reconcileEditedValuesAfterRefill',
    ]) {
      assert.ok(pageSrc.includes(token), `TemplateFillerPage 应包含 ${token}`);
    }
  });
});
