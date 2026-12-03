import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  appendInstructionSnippet,
  buildScopeInstruction,
  canUseInterpretQa,
  findPageMarkerLineIndex,
  formatDocumentStatsSummary,
  formatPageCountLabel,
  formatPageRangeLabel,
  formatSourceBadgeLabel,
  normalizeSourceRef,
  resolveChapterTopGenerateAction,
  resolveDocumentStructure,
  resolveFormatSpec,
} from '../renderer/src/utils/tenderStructure';

const rendererSrcRoot = path.resolve(process.cwd(), 'renderer/src');

function readRenderer(relPath: string): string {
  return fs.readFileSync(path.join(rendererSrcRoot, relPath), 'utf8');
}

describe('招标文档结构解析、来源定位与页码范围指令纯函数', () => {
  it('正确格式化来源角标、页码范围与文档页数/字数/表格统计', () => {
    const src = normalizeSourceRef({
      doc_id: 'doc_1',
      file_name: '招标文件.pdf',
      page: 18,
      line_range: [102, 118],
      verified: true,
    });
    assert.deepEqual(src, {
      doc_id: 'doc_1',
      file_name: '招标文件.pdf',
      page: 18,
      line_range: [102, 118],
      verified: true,
    });
    assert.equal(formatSourceBadgeLabel(src), '招标文件.pdf · 第 18 页');
    assert.equal(formatSourceBadgeLabel({ page: 9 }), 'P9');
    assert.equal(formatSourceBadgeLabel({ file_name: '附件2.docx' }), '附件2.docx');
    assert.equal(formatSourceBadgeLabel(null), '');

    assert.equal(formatPageRangeLabel(25, 42), 'P25–P42');
    assert.equal(formatPageRangeLabel(42, 25), 'P25–P42');
    assert.equal(formatPageRangeLabel(18, 18), 'P18');
    assert.equal(formatPageRangeLabel(null, null), '');

    assert.equal(formatPageCountLabel(68, false), '68 页');
    assert.equal(formatPageCountLabel(24, true), '约 24 页');
    assert.deepEqual(
      formatDocumentStatsSummary({
        page_count: 68,
        page_estimated: false,
        char_count: 124500,
        table_count: 15,
        section_count: 24,
      }),
      ['68 页', '12.5 万字', '15 个表格', '24 节'],
    );
    assert.deepEqual(
      formatDocumentStatsSummary({
        page_count: 24,
        page_estimated: true,
        char_count: 8600,
      }),
      ['约 24 页', '8,600 字'],
    );
  });

  it('resolveDocumentStructure 支持主字段、dimensions._document_structure 兜底与老项目降级分组', () => {
    // 1) 从 dimensions._document_structure 兜底读取并合并文档统计
    const fromDims = resolveDocumentStructure({
      rawDimensions: {
        _document_structure: {
          files: [
            {
              doc_id: 'd1',
              file_name: '主招标文件.pdf',
              sections: [
                { id: 's1', title: '第一章 招标公告', level: 1, page_start: 1, page_end: 5 },
                { id: 's2', title: '第四章 采购需求', level: 1, page_start: 25, page_end: 42 },
              ],
            },
          ],
        },
      },
      fallbackDocs: [
        {
          id: 'd1',
          file_name: '主招标文件.pdf',
          file_size: 102400,
          type: 'tender',
          parsed: true,
          created_at: '2026-01-01',
          page_count: 68,
          char_count: 52000,
          table_count: 9,
        },
      ],
    });
    assert.equal(fromDims.files.length, 1);
    assert.equal(fromDims.files[0].page_count, 68);
    assert.equal(fromDims.files[0].table_count, 9);
    assert.equal(fromDims.total_pages, 68);
    assert.equal(fromDims.total_sections, 2);

    // 2) 老项目仅有 { title, level } 时按单文档优雅降级
    const legacy = resolveDocumentStructure({
      fallbackSections: [
        { title: '一、项目概况', level: 1 },
        { title: '1.1 建设目标', level: 2 },
      ],
      fallbackDocs: [
        {
          id: 'legacy_1',
          file_name: '老标书.docx',
          file_size: 4096,
          type: 'tender',
          parsed: true,
          created_at: '2025-01-01',
          page_count: 20,
          page_estimated: true,
        },
      ],
    });
    assert.equal(legacy.files.length, 1);
    assert.equal(legacy.files[0].file_name, '老标书.docx');
    assert.equal(legacy.files[0].sections?.length, 2);
    assert.equal(legacy.total_pages, 20);
  });

  it('resolveFormatSpec 支持主字段与 dimensions._format_spec 兜底读取', () => {
    const spec = resolveFormatSpec({
      rawDimensions: {
        _format_spec: {
          has_strict_format: true,
          volumes: ['资格审查分册', '商务技术分册'],
          required_chapters: ['一、投标函', '二、技术方案'],
          required_attachments: [
            { code: '附件一', name: '投标函', full_title: '附件一 投标函', volume: '商务技术分册', chapter_type: 'form' },
          ],
        },
      },
    });
    assert.ok(spec);
    assert.equal(spec.has_strict_format, true);
    assert.deepEqual(spec.volumes, ['资格审查分册', '商务技术分册']);
    assert.equal(spec.required_attachments?.length, 1);
    assert.equal(resolveFormatSpec({}), null);
  });

  it('buildScopeInstruction 与 appendInstructionSnippet 生成规范大纲/正文引用指令并自动去重', () => {
    const outlineCmd = buildScopeInstruction({
      fileName: '采购需求.pdf',
      pageStart: 18,
      pageEnd: 12,
      intent: 'outline_titles',
    });
    assert.equal(outlineCmd, '请按《采购需求.pdf》第 12 页至第 18 页的标题作为大纲');

    const refCmd = buildScopeInstruction({
      fileName: '采购需求.pdf',
      pageStart: 12,
      pageEnd: 18,
      intent: 'reference',
    });
    assert.equal(refCmd, '参考《采购需求.pdf》第 12 页至第 18 页');

    const singlePage = buildScopeInstruction({
      fileName: '技术规格书.pdf',
      pageStart: 7,
      pageEnd: 7,
      intent: 'reference',
    });
    assert.equal(singlePage, '参考《技术规格书.pdf》第 7 页');

    const bySection = buildScopeInstruction({
      fileName: '招标文件.docx',
      sectionTitle: '第四章 采购需求',
      intent: 'outline_titles',
    });
    assert.equal(bySection, '请按《招标文件.docx》「第四章 采购需求」的章节标题作为大纲');

    // 去重拼接
    const joined = appendInstructionSnippet('请突出应急保障方案', refCmd);
    assert.equal(joined, '请突出应急保障方案\n参考《采购需求.pdf》第 12 页至第 18 页');
    assert.equal(appendInstructionSnippet(joined, refCmd), joined);
  });

  it('canUseInterpretQa 与 resolveChapterTopGenerateAction 及页码标记查找逻辑严格正确', () => {
    assert.equal(canUseInterpretQa(false, 2), false);
    assert.equal(canUseInterpretQa(true, 0), false);
    assert.equal(canUseInterpretQa(true, 1), true);

    assert.equal(
      resolveChapterTopGenerateAction({ hasExistingContent: false, revisionInstruction: '' }),
      'generate_fresh',
    );
    assert.equal(
      resolveChapterTopGenerateAction({
        hasExistingContent: true,
        revisionInstruction: '补充运维SLA指标表',
      }),
      'rewrite_with_instruction',
    );
    assert.equal(
      resolveChapterTopGenerateAction({ hasExistingContent: true, revisionInstruction: '   ' }),
      'confirm_overwrite_fresh',
    );

    const previewText = '前言\n─── 第 1 页 ───\n第一页内容\n─── 第 18 页 ───\n第十八页参数';
    assert.ok(findPageMarkerLineIndex(previewText, 18) > findPageMarkerLineIndex(previewText, 1));
    assert.equal(findPageMarkerLineIndex(previewText, 99), -1);
  });
});

describe('前端契约与页面改造静态校验（api.ts / InterpretPage / GeneratePage / TenderScopePicker）', () => {
  it('api.ts 完整定义冻结 JSON 契约类型', () => {
    const apiSrc = readRenderer('services/api.ts');
    for (const token of [
      'export interface TenderSourceRef',
      'export interface InterpretDocumentItem',
      'export interface InterpretDocumentPreviewResponse',
      'export interface InterpretSectionItem',
      'export interface DocumentStructureFile',
      'export interface DocumentStructureData',
      'export interface FormatSpecAttachment',
      'export interface FormatSpecData',
      'page_count?: number | null;',
      'page_estimated?: boolean;',
      'char_count?: number;',
      'table_count?: number;',
      'section_count?: number;',
      'source?: TenderSourceRef | null;',
      'document_structure?: DocumentStructureData | null;',
      'format_spec?: FormatSpecData | null;',
    ]) {
      assert.ok(apiSrc.includes(token), `api.ts 缺少契约定义: ${token}`);
    }
  });

  it('InterpretPage 落地目录与格式 Tab、来源角标、默认展开前3核心板块、15维度新字段中文标签与非零表格数修复', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 目录与格式 Tab 与快捷带入大纲/复制指令
    assert.ok(src.includes("key: 'structure'"));
    assert.ok(src.includes("label: '目录与格式'"));
    assert.ok(src.includes('renderStructureTab()'));
    assert.ok(src.includes('招标文件章节目录与页码导航'));
    assert.ok(src.includes('投标文件格式与组成清单'));
    assert.ok(src.includes('以此范围去生成大纲'));
    assert.ok(src.includes('复制指令'));

    // 2) 来源角标与预览联动（兼容 content 与 parsed_content）
    assert.ok(src.includes('renderSourceBadge('));
    assert.ok(src.includes('data.content || data.parsed_content'));
    assert.ok(src.includes('formatDocumentStatsSummary('));
    assert.strictEqual(src.includes('tables_count: 0,'), false, '不应再将 restoreProjectState 中的 tables_count 硬编码为 0');

    // 3) DEFAULT_COLLAPSED_KP_SECTIONS 默认展开前 3 个核心板块
    const defaultCollapsedMatch = src.match(
      /const DEFAULT_COLLAPSED_KP_SECTIONS: Record<string, boolean> = \{[\s\S]*?\};/,
    );
    assert.ok(defaultCollapsedMatch, '应存在 DEFAULT_COLLAPSED_KP_SECTIONS');
    assert.strictEqual(defaultCollapsedMatch[0].includes('mandatory_technical: true'), false);
    assert.strictEqual(defaultCollapsedMatch[0].includes('qualification_redlines: true'), false);
    assert.strictEqual(defaultCollapsedMatch[0].includes('scoring_points: true'), false);

    // 4) 15 维度新增子字段中文标签全部配置完成
    const requiredFieldLabels: Array<[string, string]> = [
      ['max_limit_price', '最高限价/控制价'],
      ['agency_name', '招标代理机构'],
      ['delivery_period', '工期/交货期/服务期'],
      ['project_location', '实施/交货地点'],
      ['sme_policy', '中小企业扶持政策'],
      ['consortium_allowed', '联合体要求'],
      ['import_allowed', '进口产品要求'],
      ['site_survey', '现场踏勘/答疑'],
      ['procurement_items', '采购标的/货物清单'],
      ['deliverables', '交付物清单'],
      ['team_requirements', '团队与人员要求'],
      ['sla_and_training', '培训与售后运维SLA'],
      ['performance_bond', '履约保证金'],
      ['agency_fee', '招标代理服务费'],
      ['bid_validity', '投标有效期'],
      ['copies_and_sealing', '份数与分册装订要求'],
      ['sample_or_demo', '样品/演示/述标要求'],
      ['delivery_and_schedule', '交货/服务进度要求'],
      ['ip_and_confidentiality', '知识产权与保密条款'],
    ];
    for (const [key, label] of requiredFieldLabels) {
      assert.ok(
        src.includes(`${key}: '${label}'`),
        `FIELD_LABELS 缺少 ${key}: '${label}'`,
      );
    }
  });

  it('GeneratePage 补齐首次大纲输入与文件页码选择器、重写旧正文保护及小节 supplement 透传', () => {
    const genSrc = readRenderer('pages/GeneratePage.tsx');
    const pickerSrc = readRenderer('components/common/TenderScopePicker.tsx');

    // 1) 首次大纲空态输入框 + 文件页码选择器 + 传入 feedback
    assert.ok(genSrc.includes('生成要求 / 指定文件页码范围（选填）'));
    assert.ok(genSrc.includes('interpretApi'));
    assert.ok(genSrc.includes('.listDocuments(selectedProjectId)'));
    assert.ok(genSrc.includes('consumePendingOutlineScopeIntent(selectedProjectId)'));
    assert.ok(genSrc.includes('<TenderScopePicker'));
    // 大纲空态、大纲改写、补充素材、按意见重写、单小节共 5 处接入 TenderScopePicker
    const pickerUsages = genSrc.match(/<TenderScopePicker/g) || [];
    assert.ok(pickerUsages.length >= 5, `GeneratePage 应在 5 处接入 TenderScopePicker，当前为 ${pickerUsages.length}`);

    // 2) 章节顶栏主按钮严防静默丢弃旧正文与修改意见
    assert.ok(genSrc.includes('resolveChapterTopGenerateAction'));
    assert.ok(genSrc.includes("type: 'regenerate_chapter_fresh'"));
    assert.ok(
      genSrc.includes('当前章节已有正文，直接从零重新生成将覆盖现有内容（历史版本可在版本记录中找回）。若需在现有正文基础上调整，请使用「按意见重写」。'),
      '无修改意见直接覆盖正文前必须弹出明确的二次确认提示',
    );
    assert.ok(genSrc.includes('按意见重写本章'));

    // 3) 单小节生成补传 supplement 与修改意见时的 current_subsection_content
    const subGenIdx = genSrc.indexOf('const handleGenerateSubsection = async');
    assert.ok(subGenIdx > 0);
    const subGenBlock = genSrc.slice(subGenIdx, subGenIdx + 2000);
    assert.ok(subGenBlock.includes('supplement: chapterSupplement'), '单小节生成必须补传当前内存态 chapterSupplement');
    assert.ok(
      subGenBlock.includes('subsectionDirty || (Boolean(revText) && Boolean(subsectionContent.trim()))'),
      '填写小节修改意见且已有正文时必须带出 current_subsection_content',
    );

    // 4) TenderScopePicker 关键按钮与无原生 confirm
    assert.ok(pickerSrc.includes('按该页码范围标题生成大纲'));
    assert.ok(pickerSrc.includes('插入参考范围'));
    assert.strictEqual(pickerSrc.includes('window.confirm'), false);
    assert.strictEqual(genSrc.includes('window.confirm'), false);
  });
});
