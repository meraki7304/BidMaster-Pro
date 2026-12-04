import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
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

describe('前端契约与页面改造静态校验（api.ts / InterpretPage / GeneratePage 纯自然语言交互）', () => {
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
      'target_sub_node_ids?: string[];',
      'getScoreCoverage: (projectId: string, useAi?: boolean)',
      'use_ai: Boolean(useAi)',
    ]) {
      assert.ok(apiSrc.includes(token), `api.ts 缺少契约定义: ${token}`);
    }
  });

  it('InterpretPage 落地目录与格式 Tab、来源角标、默认展开前3核心板块、15维度新字段中文标签与非零表格数修复', () => {
    const src = readRenderer('pages/InterpretPage.tsx');

    // 1) 目录与格式 Tab 清爽展示文件目录、页码角标与格式清单（移除冗余按钮）
    assert.ok(src.includes("key: 'structure'"));
    assert.ok(src.includes("label: '目录与格式'"));
    assert.ok(src.includes('renderStructureTab()'));
    assert.ok(src.includes('招标文件章节目录与页码导航'));
    assert.ok(src.includes('投标文件格式与组成清单'));
    assert.strictEqual(src.includes('以此范围去生成大纲'), false, '目录与格式 Tab 不再展示冗余的「以此范围去生成大纲」按钮');
    assert.strictEqual(src.includes('复制指令'), false, '目录与格式 Tab 不再展示冗余的「复制指令」按钮');
    assert.strictEqual(
      src.includes('向招标文件提问'),
      false,
      '招标解读页顶栏已移除独立的「向招标文件提问」按钮，统一收归右下角全局 AI 小助手',
    );
    assert.strictEqual(
      src.includes('openGlobalTenderQaAssistant'),
      false,
      'InterpretPage 不再保留冗余的 openGlobalTenderQaAssistant 辅助函数',
    );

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

  it('GeneratePage 彻底移除 TenderScopePicker，回归纯自然语言意见输入并保留旧稿保护与小节 supplement 透传', () => {
    const pickerPath = path.join(rendererSrcRoot, 'components/common/TenderScopePicker.tsx');
    assert.strictEqual(fs.existsSync(pickerPath), false, 'TenderScopePicker.tsx 应已彻底删除');

    const genSrc = readRenderer('pages/GeneratePage.tsx');

    // 1) 彻底移除选择器与冗余跨页意图代码，保留简洁纯文本大纲意见输入框并透传 feedback
    assert.strictEqual(genSrc.includes('TenderScopePicker'), false, 'GeneratePage 不应再包含 TenderScopePicker');
    assert.strictEqual(
      genSrc.includes('引用招标文件与页码范围'),
      false,
      'GeneratePage 不应再包含「引用招标文件与页码范围」选择条',
    );
    assert.strictEqual(
      genSrc.includes('consumePendingOutlineScopeIntent'),
      false,
      'GeneratePage 不应再残留 consumePendingOutlineScopeIntent',
    );
    assert.ok(genSrc.includes('生成要求 / 补充意见（选填）'));
    assert.ok(
      genSrc.includes('outlineFeedback.trim() ? { feedback: outlineFeedback.trim() } : undefined'),
      '首次 AI 生成目录必须透传非空 outlineFeedback 作为 feedback',
    );

    // 2) 多级小节作用范围树迁回左侧章节目录树（默认全收起，按需展开 2/3/4 级复选框树）+ 右侧保持 100% 统一整章工作台与轻量徽标回显
    assert.strictEqual(
      genSrc.includes('单小节独立改写 / 生成'),
      false,
      '不应再保留顶栏与二级工具条之间的常驻蓝色小节独立改写横条',
    );
    assert.strictEqual(
      genSrc.includes('groupedSubNodes'),
      false,
      '左侧边栏应通过 buildChapterSubtreeSelectorItems 渲染真实 2/3/4 级树，不再使用旧版 groupedSubNodes 单小节跳转列表',
    );
    assert.ok(
      genSrc.includes('展开 ${ch.title} 小节'),
      '左侧大章应提供按需展开小节树的箭头按钮',
    );
    assert.ok(
      genSrc.includes('收起 ${ch.title} 小节'),
      '左侧大章应提供收起小节树的箭头按钮',
    );
    assert.ok(
      genSrc.includes('completedSubCount}/${chSubs.length} 节'),
      '左侧大章卡片应保留 M/N 节进度文案',
    );
    assert.ok(genSrc.includes('小节作用范围树'), '左侧展开区应渲染多级小节作用范围树');
    assert.ok(genSrc.includes('勾选待写'), '左侧展开子树顶部应提供「勾选待写」极简操作');
    assert.ok(genSrc.includes('清空({chSelectedCount})'), '左侧展开子树顶部在已勾选时应提供「清空(N)」操作');
    assert.ok(genSrc.includes('selectedTargetSubNodeIds'));
    assert.ok(genSrc.includes('pendingTargetSubNodeIdsRef'), '跨章勾选左侧子节时应缓存目标小节 ID 防止切章 effect 清空');
    assert.ok(genSrc.includes('switchChapterWithTargetSubNodes'), '跨章勾选左侧子节时应自动切到目标大章并保持统一整章视图');
    assert.ok(genSrc.includes('target_sub_node_ids: options.targetSubNodeIds'));

    // 右侧「按意见重写」面板彻底移除占垂直空间的作用范围大卡片，仅保留标题旁轻量「已选 N 个小节」徽标与清空 ×
    const revisionDrawerStart = genSrc.indexOf("{activeToolDrawer === 'revision' && (() => {");
    const illustrationDrawerStart = genSrc.indexOf("{activeToolDrawer === 'illustration' && (");
    assert.ok(
      revisionDrawerStart > 0 && illustrationDrawerStart > revisionDrawerStart,
      '应定位到右侧「按意见重写」抽屉区块',
    );
    const revisionDrawerBlock = genSrc.slice(revisionDrawerStart, illustrationDrawerStart);
    assert.strictEqual(
      revisionDrawerBlock.includes('作用范围：未勾选时针对整章'),
      false,
      '右侧重写面板不应再包含冗余的作用范围选择卡片',
    );
    assert.strictEqual(
      revisionDrawerBlock.includes('buildChapterSubtreeSelectorItems'),
      false,
      '多级小节树形选择器不应再渲染在右侧重写面板内',
    );
    assert.strictEqual(
      genSrc.includes('勾选待写小节'),
      false,
      '旧版右侧面板内的「勾选待写小节」卡片按钮应已移除',
    );
    assert.strictEqual(
      genSrc.includes('清空选中'),
      false,
      '旧版右侧面板内的「清空选中」卡片按钮应已移除',
    );
    assert.ok(
      revisionDrawerBlock.includes('已选 {validTargetSubNodeIds.length} 个小节'),
      '右侧重写面板标题栏应轻量回显「已选 N 个小节」徽标',
    );
    assert.ok(
      revisionDrawerBlock.includes('aria-label="清空已选小节"'),
      '右侧轻量徽标应提供一键清空小节选择按钮',
    );
    assert.ok(genSrc.includes('AI 生成已选 (${validTargetSubNodeIds.length})'));
    assert.ok(genSrc.includes('按意见重写已选 (${validTargetSubNodeIds.length})'));
    assert.ok(genSrc.includes('重新生成已选 (${validTargetSubNodeIds.length})'));
    assert.ok(genSrc.includes('按意见 / 指定小节撰写'));
    assert.ok(genSrc.includes('resolveChapterTopGenerateAction'));
    assert.ok(genSrc.includes('currentContent: existingOrDraft'));
    assert.ok(genSrc.includes("type: 'regenerate_chapter_fresh'"));
    assert.ok(genSrc.includes("type: 'regenerate_subsection_fresh'"));
    assert.ok(
      genSrc.includes('当前章节已有正文，直接从零重新生成将覆盖现有内容（历史版本可在版本记录中找回）。若需在现有正文基础上调整，请使用「按意见重写」。'),
      '无修改意见直接覆盖正文前必须弹出明确的二次确认提示',
    );
    assert.ok(genSrc.includes('按意见重写本章'));
    assert.ok(genSrc.includes('setSelectedTargetSubNodeIds([resolvedSubNodeId])'));

    // 左侧章节目录树本身不进入旧版 selectedSubsectionId 单小节独立视图
    const sidebarListStart = genSrc.indexOf('/* 独立滚动章节目录列表');
    const sidebarListEnd = genSrc.indexOf('/* 右侧栏 (1fr)：专注型章节创作与精修工作台');
    assert.ok(sidebarListStart > 0 && sidebarListEnd > sidebarListStart, '应定位到左侧章节目录列表区块');
    const sidebarListBlock = genSrc.slice(sidebarListStart, sidebarListEnd);
    assert.ok(sidebarListBlock.includes('buildChapterSubtreeSelectorItems'), '左侧目录树应复用 buildChapterSubtreeSelectorItems 渲染 2/3/4 级节点');
    assert.ok(sidebarListBlock.includes('toggleGroupLeafSelection(ch.id, item.leafIds)'), '左侧目录树节点勾选应联动父组全选/取消全部叶子节点');
    assert.strictEqual(
      sidebarListBlock.includes('requestSubsectionSelect'),
      false,
      '左侧目录树点击子节不得进入旧版单小节独立视图',
    );
    assert.strictEqual(
      sidebarListBlock.includes('applySubsectionSelection'),
      false,
      '左侧目录树点击子节不得调用 applySubsectionSelection',
    );

    // 3) 左侧章节列表默认全收起，加载/切章时不自动展开小章节（仅用户点击箭头或 URL 携带 subNodeId 跳转时展开）
    assert.strictEqual(
      genSrc.includes("prev[chapterId] === undefined ? { ...prev, [chapterId]: true } : prev"),
      false,
      '切换或加载章节时不应自动展开左侧小章节列表',
    );
    assert.ok(
      genSrc.includes('setExpandedSidebarChapterIds((prev) => ({ ...prev, [targetChapterId]: true }))'),
      '跨页 URL 携带 ?subNodeId=... 跳转时应自动展开对应大章',
    );

    // 4) 单小节生成补传 supplement 与修改意见时的 current_subsection_content
    const subGenIdx = genSrc.indexOf('const handleGenerateSubsection = async');
    assert.ok(subGenIdx > 0);
    const subGenBlock = genSrc.slice(subGenIdx, subGenIdx + 2000);
    assert.ok(subGenBlock.includes('supplement: chapterSupplement'), '单小节生成必须补传当前内存态 chapterSupplement');
    assert.ok(
      subGenBlock.includes('subsectionDirty || (Boolean(revText) && Boolean(subsectionContent.trim()))'),
      '填写小节修改意见且已有正文时必须带出 current_subsection_content',
    );

    // 5) 无原生 confirm
    assert.strictEqual(genSrc.includes('window.confirm'), false);

    // 6) 正文二级工具条整合（移除独立补充素材与扩写/润色按钮）+ 统一「按意见重写」面板（含四级小节层级选择、精修切换与内嵌补充素材）
    assert.strictEqual(
      genSrc.includes("aria-expanded={activeToolDrawer === 'supplement'}"),
      false,
      '二级工具条不应再包含独立的「补充素材」按钮',
    );
    assert.strictEqual(
      genSrc.includes("aria-expanded={activeToolDrawer === 'expand'}"),
      false,
      '二级工具条不应再包含独立的「扩写/润色」按钮',
    );
    assert.strictEqual(
      genSrc.includes("{activeToolDrawer === 'supplement' &&"),
      false,
      '不应再渲染独立的 supplement 抽屉块',
    );
    assert.strictEqual(
      genSrc.includes("{activeToolDrawer === 'expand' &&"),
      false,
      '不应再渲染独立的 expand 抽屉块',
    );
    assert.ok(genSrc.includes('按意见生成/改写'));
    assert.ok(genSrc.includes('扩写充实'));
    assert.ok(genSrc.includes('专业润色'));
    assert.ok(genSrc.includes('精简去水'));
    assert.ok(genSrc.includes('量化指标'));
    assert.ok(genSrc.includes('本章补充素材'));
    assert.ok(genSrc.includes('保存素材'));
    assert.ok(genSrc.includes('setSupplementCollapsibleOpen(true)'));
    assert.ok(genSrc.includes('buildChapterSubtreeSelectorItems'));
    assert.ok(genSrc.includes('toggleGroupLeafSelection'));

    // 7) 目录页「评分项漏项核对」接入双层 AI 语义核对与父章挂入建议，并同步实时上下文到全局小助手
    assert.ok(genSrc.includes('AI 语义核对中...'));
    assert.ok(genSrc.includes('suggested_parent_id'));
    assert.ok(genSrc.includes('suggested_parent_title'));
    assert.ok(genSrc.includes('建议挂入《'));
    assert.ok(genSrc.includes('补齐此项'));
    assert.ok(genSrc.includes('resolveSuggestedParentNode'));
    assert.ok(genSrc.includes('evaluateCoverage(selectedProjectId, outlineNodes, false, false, false, true)'));
    assert.ok(genSrc.includes('useAssistantContextStore'));
  });
});
