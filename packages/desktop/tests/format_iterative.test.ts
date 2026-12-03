import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  EMPTY_STYLE_OVERRIDES_FORM,
  appendIterationRound,
  createEmptyIterationSession,
  formatStyleOverridesSummary,
  resetBaseToOriginal,
  resolveEffectiveBase,
  selectIterationRound,
  serializeStyleOverrides,
  setBaseToRound,
  styleOverridesToFormState,
  type StyleOverridesFormState,
} from '../renderer/src/pages/FormatPage';

describe('C5 Word 排版微调覆盖参数（style_overrides）序列化与边界校验', () => {
  it('空表单与默认占位值输出空对象且不生成冗余 JSON', () => {
    const res = serializeStyleOverrides(EMPTY_STYLE_OVERRIDES_FORM);
    assert.deepStrictEqual(res.overrides, {});
    assert.strictEqual(res.json, undefined);
    assert.deepStrictEqual(res.errors, []);
    assert.strictEqual(res.activeCount, 0);
    assert.strictEqual(formatStyleOverridesSummary(res.overrides), '模板默认（未微调）');

    const withSentinel = serializeStyleOverrides({
      body_font: '__default__',
      heading_font: '__default__',
      header_text: '   ',
    });
    assert.strictEqual(withSentinel.activeCount, 0);
    assert.strictEqual(withSentinel.json, undefined);
  });

  it('合法微调参数按确定性键序序列化并支持表单往返与摘要生成', () => {
    const form: StyleOverridesFormState = {
      body_font: '宋体',
      heading_font: '黑体',
      body_size_pt: '12',
      line_spacing: '1.5',
      first_line_indent_chars: '0',
      margin_top_cm: '2.5',
      margin_bottom_cm: '2.4',
      margin_left_cm: '2.8',
      margin_right_cm: '2.3',
      header_text: 'XX市政工程投标文件（技术标）',
    };
    const res = serializeStyleOverrides(form);
    assert.deepStrictEqual(res.errors, []);
    assert.strictEqual(res.activeCount, 10);
    assert.deepStrictEqual(res.overrides, {
      body_font: '宋体',
      body_size_pt: 12,
      first_line_indent_chars: 0,
      header_text: 'XX市政工程投标文件（技术标）',
      heading_font: '黑体',
      line_spacing: 1.5,
      margin_bottom_cm: 2.4,
      margin_left_cm: 2.8,
      margin_right_cm: 2.3,
      margin_top_cm: 2.5,
    });
    assert.ok(res.json);
    assert.deepStrictEqual(Object.keys(JSON.parse(res.json)), Object.keys(res.overrides).sort());

    // 等价数值（"12" vs "12.00"）序列化输出完全一致，保证与后端去重键对齐
    const eqRes = serializeStyleOverrides({
      ...form,
      body_size_pt: '12.00',
      margin_left_cm: '2.80',
    });
    assert.strictEqual(eqRes.json, res.json);

    // 固定磅值行距（如 28 磅）也合法通过
    const ptSpacing = serializeStyleOverrides({ line_spacing: '28', body_size_pt: '10.5' });
    assert.deepStrictEqual(ptSpacing.errors, []);
    assert.strictEqual(ptSpacing.overrides.line_spacing, 28);
    assert.strictEqual(ptSpacing.overrides.body_size_pt, 10.5);

    const summary = formatStyleOverridesSummary(res.overrides);
    assert.ok(summary.includes('正文宋体'));
    assert.ok(summary.includes('小四(12pt)'));
    assert.ok(summary.includes('1.5倍行距'));
    assert.ok(summary.includes('无首行缩进'));
    assert.ok(summary.includes('左2.8'));
    assert.ok(summary.includes('页眉'));

    // 往返还原表单
    const roundTripForm = styleOverridesToFormState(res.overrides);
    assert.deepStrictEqual(roundTripForm, form);
  });

  it('非法或越界数值、非法字符与超长页眉严格输出校验错误', () => {
    assert.ok(serializeStyleOverrides({ body_size_pt: '3' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ body_size_pt: '80' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ line_spacing: '0.5' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ line_spacing: '7.5' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ line_spacing: '120' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ first_line_indent_chars: '-1' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ first_line_indent_chars: '9' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ margin_left_cm: '0.2' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ margin_right_cm: '8.5' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ body_font: '宋体<script>' }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ header_text: 'A'.repeat(121) }).errors.length > 0);
    assert.ok(serializeStyleOverrides({ header_text: '非法\n换行' }).errors.length > 0);
  });
});

describe('C5 Word 排版多轮迭代轮次栈管理与基底切换', () => {
  it('完整覆盖初始上传 -> 格式检查 -> 第2轮排版 -> 设为基底 -> 复检问题清零 -> 转PDF/原稿对比 -> 切回历史轮次与换回原稿', () => {
    let session = createEmptyIterationSession('技术标初稿.docx');
    assert.strictEqual(session.rounds.length, 0);
    assert.strictEqual(resolveEffectiveBase(session).mode, 'original_upload');
    assert.strictEqual(resolveEffectiveBase(session).sourceFileName, null);

    // 第 1 轮：初始上传执行格式检查（检出 8 处问题，服务端留存原稿句柄）
    session = appendIterationRound(session, {
      action: 'check',
      template: '通用标准标书',
      result: {
        total_issues: 8,
        compliance_rate: 72.5,
        uploaded_file_name: 'check_111111111111_技术标初稿.docx',
      },
      originalDisplayName: '技术标初稿.docx',
    });
    assert.strictEqual(session.rounds.length, 1);
    assert.strictEqual(session.originalFileName, 'check_111111111111_技术标初稿.docx');
    const r1 = session.rounds[0];
    assert.strictEqual(r1.roundNumber, 1);
    assert.strictEqual(r1.canContinueAsBase, false);
    assert.strictEqual(r1.issueCount, 8);
    assert.strictEqual(r1.issueDelta, null);
    assert.strictEqual(session.selectedRoundId, r1.id);

    // 第 1 轮结束后原稿已缓存在服务端，后续基于原稿操作免重传
    const baseAfterR1 = resolveEffectiveBase(session);
    assert.strictEqual(baseAfterR1.mode, 'original_server');
    assert.strictEqual(baseAfterR1.sourceFileName, 'check_111111111111_技术标初稿.docx');

    // 非 .docx 产出轮次（check）不可设为排版基底
    const unchanged = setBaseToRound(session, r1.id);
    assert.strictEqual(unchanged.activeBaseMode, 'original');

    // 第 2 轮：套用模板 + 微调参数一键排版
    session = appendIterationRound(session, {
      action: 'format',
      template: '通用标准标书',
      styleOverrides: { body_size_pt: 12, line_spacing: 1.5, margin_left_cm: 2.8, header_text: '技术标页眉' },
      result: {
        output_path: '/tmp/uploads/formatted/u1/iter_format_222222222222_技术标初稿.docx',
        output_file_name: 'iter_format_222222222222_技术标初稿.docx',
        file_name: 'iter_format_222222222222_技术标初稿.docx',
        active_template: '通用标准标书',
        stats: { paragraphs: 20, headings: 4, body: 16, tables: 2 },
      },
    });
    const r2 = session.rounds[1];
    assert.strictEqual(r2.roundNumber, 2);
    assert.strictEqual(r2.canContinueAsBase, true);
    assert.strictEqual(r2.outputFileName, 'iter_format_222222222222_技术标初稿.docx');
    assert.ok(r2.overridesSummary.includes('1.5倍行距'));

    // 将第 2 轮设为下一轮输入基底
    session = setBaseToRound(session, r2.id);
    assert.strictEqual(session.activeBaseMode, 'round');
    assert.strictEqual(session.activeBaseRoundId, r2.id);
    assert.strictEqual(session.activeBaseFileName, r2.outputFileName);
    const baseOnR2 = resolveEffectiveBase(session);
    assert.strictEqual(baseOnR2.mode, 'round');
    assert.strictEqual(baseOnR2.sourceFileName, r2.outputFileName);
    assert.strictEqual(baseOnR2.originalFileName, 'check_111111111111_技术标初稿.docx');

    // 第 3 轮：基于第 2 轮产物执行格式复检 -> 问题清零，自动计算相对第 1 轮的变化量 -8
    session = appendIterationRound(session, {
      action: 'check',
      template: '通用标准标书',
      styleOverrides: r2.styleOverrides,
      result: {
        total_issues: 0,
        compliance_rate: 100,
      },
    });
    const r3 = session.rounds[2];
    assert.strictEqual(r3.roundNumber, 3);
    assert.strictEqual(r3.issueCount, 0);
    assert.strictEqual(r3.issueDelta, -8);
    assert.strictEqual(r3.complianceRate, 100);

    // 第 4 轮：基于第 2 轮产物直接转 PDF（PDF 轮次不可作为下一轮 .docx 基底，但保留独立下载路径）
    session = appendIterationRound(session, {
      action: 'pdf',
      template: '通用标准标书',
      result: {
        output_path: '/tmp/exports/_standalone/u1/iter_format_222222222222_技术标初稿.pdf',
        output_file_name: 'iter_format_222222222222_技术标初稿.pdf',
        file_name: '技术标初稿.pdf',
        page_count: 12,
        bookmark_count: 4,
      },
    });
    const r4 = session.rounds[3];
    assert.strictEqual(r4.canContinueAsBase, false);
    assert.strictEqual(setBaseToRound(session, r4.id).activeBaseRoundId, r2.id);

    // 第 5 轮：与最初原稿生成修订对比文档
    session = appendIterationRound(session, {
      action: 'revision',
      template: '',
      result: {
        output_path: '/tmp/uploads/formatted/u1/rev_out_555555555555_技术标初稿_revised.docx',
        output_file_name: 'rev_out_555555555555_技术标初稿_revised.docx',
        file_name: '技术标初稿_修订对比.docx',
        total_changes: 5,
      },
    });
    assert.strictEqual(session.rounds.length, 5);
    assert.strictEqual(session.selectedRoundId, session.rounds[4].id);

    // 一键切回历史第 2 轮查看报告，不影响轮次栈与基底状态
    session = selectIterationRound(session, r2.id);
    assert.strictEqual(session.selectedRoundId, r2.id);
    assert.strictEqual(session.rounds.length, 5);
    assert.strictEqual(session.activeBaseRoundId, r2.id);

    // 换回最初原稿作为基底
    session = resetBaseToOriginal(session);
    assert.strictEqual(session.activeBaseMode, 'original');
    assert.strictEqual(session.activeBaseRoundId, null);
    assert.strictEqual(session.activeBaseFileName, 'check_111111111111_技术标初稿.docx');
    const restoredBase = resolveEffectiveBase(session);
    assert.strictEqual(restoredBase.mode, 'original_server');
    assert.strictEqual(restoredBase.sourceFileName, 'check_111111111111_技术标初稿.docx');
    assert.ok(restoredBase.label.includes('最初原稿'));
  });

  it('FormatPage.tsx 具备 C5 完整交互入口且通过默认导入 api 接力调用 /format/iterate', () => {
    const pageSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/pages/FormatPage.tsx'),
      'utf-8',
    );
    assert.ok(pageSrc.includes("import api, {"), '应直接默认导入 api，不修改 api.ts');
    assert.ok(pageSrc.includes("'/format/iterate'"), '应接入免重传接力接口 /format/iterate');
    assert.ok(pageSrc.includes('版式微调参数（可选）'), '应提供可折叠版式微调参数面板');
    assert.ok(pageSrc.includes('基于本轮结果继续优化'), '应提供基于本轮结果继续优化快捷操作组');
    assert.ok(pageSrc.includes('本会话迭代记录'), '应维护本会话迭代记录列表');
    assert.ok(pageSrc.includes('换回最初原稿作为基底'), '应支持随时换回最初原稿作为基底');
  });
});
