import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  computeTemplateFillDirtyUpdates,
  filterTemplateFillFields,
  getSectionTypeLabel,
  getSourceBadgeMeta,
  shouldUseMultilineFieldInput,
} from '../renderer/src/utils/templateFiller';
import type { TemplateFillField } from '../renderer/src/services/api';

const SAMPLE_FIELDS: TemplateFillField[] = [
  {
    field_id: 'f_001',
    location: '表格1 · 第1行第2列',
    section_type: 'table_kv',
    label: '供应商全称',
    filled_value: '星辰科技有限公司',
    status: 'filled',
    source: '企业档案',
    evidence: '企业基础档案 - 企业全称',
  },
  {
    field_id: 'f_002',
    location: '表格2 · 第3行第4列',
    section_type: 'table_row',
    label: '售后响应时效承诺',
    filled_value: '7×24小时响应，2小时内到场处置，重大故障4小时内恢复运行',
    status: 'filled',
    source: '知识库',
    evidence: '售后服务标准手册.docx',
  },
  {
    field_id: 'f_003',
    location: '正文第8段',
    section_type: 'paragraph_blank',
    label: '项目专用联系人电话',
    filled_value: '',
    status: 'unfilled',
    source: '未匹配',
  },
];

describe('需求书填充工具纯逻辑（脏值计算、筛选、元数据映射）', () => {
  it('computeTemplateFillDirtyUpdates 仅提取相对服务端发生真实变化的字段', () => {
    const updates = computeTemplateFillDirtyUpdates(SAMPLE_FIELDS, {
      f_001: '星辰科技有限公司', // 与服务端一致，忽略
      f_002: '7×24小时响应，1小时内到场',
      f_003: '13800138000',
      f_ghost: '不存在的字段',
    });
    assert.deepStrictEqual(updates, {
      f_002: '7×24小时响应，1小时内到场',
      f_003: '13800138000',
    });
  });

  it('filterTemplateFillFields 支持按状态与关键词筛选（含中文类型与本地编辑值）', () => {
    assert.strictEqual(filterTemplateFillFields(SAMPLE_FIELDS, 'all', '').length, 3);
    assert.strictEqual(filterTemplateFillFields(SAMPLE_FIELDS, 'filled', '').length, 2);
    assert.strictEqual(filterTemplateFillFields(SAMPLE_FIELDS, 'unfilled', '').length, 1);

    // 搜索位置、来源依据、类型中文名与本地新填入值
    assert.deepStrictEqual(
      filterTemplateFillFields(SAMPLE_FIELDS, 'all', '表单键值').map((f) => f.field_id),
      ['f_001'],
    );
    assert.deepStrictEqual(
      filterTemplateFillFields(SAMPLE_FIELDS, 'all', '手册').map((f) => f.field_id),
      ['f_002'],
    );
    assert.deepStrictEqual(
      filterTemplateFillFields(SAMPLE_FIELDS, 'unfilled', '13800', { f_003: '13800138000' }).map(
        (f) => f.field_id,
      ),
      ['f_003'],
    );
  });

  it('getSectionTypeLabel / getSourceBadgeMeta / shouldUseMultilineFieldInput 准确映射', () => {
    assert.strictEqual(getSectionTypeLabel('table_kv'), '表单键值');
    assert.strictEqual(getSectionTypeLabel('table_row'), '表格行项');
    assert.strictEqual(getSectionTypeLabel('paragraph_blank'), '段落填空');
    assert.strictEqual(getSectionTypeLabel('inline_placeholder'), '行内占位');

    assert.strictEqual(getSourceBadgeMeta('企业档案').variant, 'primary');
    assert.strictEqual(getSourceBadgeMeta('知识库').variant, 'teal');
    assert.strictEqual(getSourceBadgeMeta('人工补充').variant, 'violet');
    assert.strictEqual(getSourceBadgeMeta('未匹配').variant, 'neutral');

    assert.strictEqual(shouldUseMultilineFieldInput(SAMPLE_FIELDS[0], '星辰科技有限公司'), false);
    assert.strictEqual(
      shouldUseMultilineFieldInput(SAMPLE_FIELDS[1], SAMPLE_FIELDS[1].filled_value),
      true,
    );
    assert.strictEqual(shouldUseMultilineFieldInput(SAMPLE_FIELDS[0], '第一行\n第二行'), true);
  });
});

describe('需求书填充、分册导出与部队采购标书 UI/API 契约静态检查', () => {
  const rendererSrc = path.resolve(process.cwd(), 'renderer/src');
  const read = (relPath: string) => fs.readFileSync(path.join(rendererSrc, relPath), 'utf8');

  it('api.ts 严格封装 /template-filler/* 与 /format/export-volumes/* 契约路径', () => {
    const apiSrc = read('services/api.ts');
    assert.ok(apiSrc.includes("'/template-filler/analyze-and-fill'"));
    assert.ok(apiSrc.includes("'/template-filler/apply-edits'"));
    assert.ok(apiSrc.includes('/template-filler/download?session_id='));
    assert.ok(apiSrc.includes('/format/export-volumes/'));
    assert.ok(apiSrc.includes('/format/volume-plan-context/'));
    assert.ok(apiSrc.includes('/format/volume-plan/'));
    assert.ok(apiSrc.includes('/format/plan-volumes/'));
    assert.ok(apiSrc.includes('saveVolumePlan:'));
    assert.ok(apiSrc.includes('export interface SavedVolumePlan'));
    assert.ok(apiSrc.includes('export interface SaveVolumePlanPayload'));
    assert.ok(apiSrc.includes('saved_volume_plan?: SavedVolumePlan | null'));
    assert.ok(apiSrc.includes('export interface TemplateFillField'));
    assert.ok(apiSrc.includes('export interface TemplateFillResponse'));
    assert.ok(apiSrc.includes('export interface ExportVolumeGroup'));
    assert.ok(apiSrc.includes('export interface VolumePlanTemplateRecommendation'));
    assert.ok(apiSrc.includes('export interface VolumePlanContextResponse'));
    assert.ok(apiSrc.includes('export interface PlanVolumesPayload'));
    assert.ok(apiSrc.includes('current_volume_groups?: ExportVolumeGroup[]'));
    assert.ok(apiSrc.includes('export interface PlanVolumesResponse'));
    assert.ok(apiSrc.includes('is_refinement?: boolean'));
    assert.ok(apiSrc.includes('template_recommendation?: VolumePlanTemplateRecommendation'));
    assert.ok(apiSrc.includes('export interface ExportVolumeItem'));
    assert.ok(apiSrc.includes('export interface ExportVolumesResponse'));
    assert.ok(apiSrc.includes('volume_groups?: ExportVolumeGroup[]'));
    assert.ok(apiSrc.includes('chapter_ids?: string[]'));
    assert.ok(apiSrc.includes('chapter_titles?: string[]'));
    assert.ok(apiSrc.includes('chapter_count?: number'));
    assert.ok(apiSrc.includes('export interface PendingManualItem'));
    assert.ok(apiSrc.includes('pending_manual_items?: PendingManualItem[]'));
    assert.ok(apiSrc.includes('pending_manual_count?: number'));
  });

  it('TemplateFillerPage 完整注册路由/侧栏/顶栏，包含待人工补充定位清单并 100% 遵循 shadcn/ui 规范', () => {
    const appSrc = read('App.tsx');
    const sidebarSrc = read('components/layout/Sidebar.tsx');
    const headerSrc = read('components/layout/Header.tsx');
    const pageSrc = read('pages/TemplateFillerPage.tsx');

    assert.ok(appSrc.includes('path="/template-filler"'));
    assert.ok(sidebarSrc.includes("path: '/template-filler'"));
    assert.ok(sidebarSrc.includes("label: '需求书填充'"));
    assert.ok(headerSrc.includes("'/template-filler': { label: '需求书填充' }"));

    // shadcn/ui + common 组件规范与禁止项
    for (const required of [
      'PageContainer',
      'PageHeader',
      'SectionHeader',
      'KpiCard',
      'Collapsible',
      'CollapsibleTrigger',
      'CollapsibleContent',
      '待人工补充位置清单',
      'handleJumpToUnfilledField',
      'tf-field-',
      'scrollIntoView',
      'ToggleGroup',
      'variant="segmented"',
      'InputGroupButton',
      'focusRing',
      'role="alert"',
      'role="status"',
      'confirmDialog',
      "from 'sonner'",
      'templateFillerApi.analyzeAndFill',
      'templateFillerApi.applyEdits',
      'templateFillerApi.download',
    ]) {
      assert.ok(pageSrc.includes(required), `TemplateFillerPage 应使用 ${required}`);
    }
    assert.strictEqual(/from '\.\.\//.test(pageSrc), false, '禁止相对路径 ../ 导入，统一使用 @/ 别名');
    assert.strictEqual(/\bring-2\s+ring-/.test(pageSrc), false, '禁止淡色光环 ring-2 ring-*');
    assert.strictEqual(/<button\b/.test(pageSrc), false, '禁止手写原生 <button>');
    assert.strictEqual(/<select\b/.test(pageSrc), false, '禁止手写原生 <select>');
    assert.strictEqual(/<textarea\b/.test(pageSrc), false, '禁止手写原生 <textarea>');
    const rawInputMatches = pageSrc.match(/<input\b[^>]*>/g) || [];
    for (const tag of rawInputMatches) {
      assert.ok(
        tag.includes('type="file"') && tag.includes('hidden'),
        `仅允许隐藏的文件选择 <input type="file">，发现：${tag}`,
      );
    }
    assert.strictEqual(pageSrc.includes('window.confirm'), false, '禁止使用 window.confirm');
    assert.strictEqual(/\bbm-[a-z-]+/.test(pageSrc), false, '禁止使用废弃 .bm-* 类名');
    assert.strictEqual(/style=\{\{/.test(pageSrc), false, '禁止内联 style={{}}');
    assert.strictEqual(/#[0-9a-fA-F]{3,8}\b/.test(pageSrc), false, '禁止硬编码十六进制颜色');
  });

  it('ExportPage、StyleTemplateSettingsPanel、PageHelpGuide 与 GeneratePage 完整支持自定义分册独立导出、需人工补充定位清单、大纲快捷补充指令与小节进度', () => {
    const exportSrc = read('pages/ExportPage.tsx');
    const settingsPanelSrc = read('components/settings/StyleTemplateSettingsPanel.tsx');
    const generateSrc = read('pages/GeneratePage.tsx');
    const helpGuideSrc = read('components/common/PageHelpGuide.tsx');

    assert.ok(exportSrc.includes('部队采购标书'));
    assert.ok(exportSrc.includes('标书建议样式模板'));
    assert.ok(exportSrc.includes('采纳建议模板'));
    assert.ok(exportSrc.includes('标书建议'));
    assert.ok(exportSrc.includes('分册独立导出（拆分为多个 Word 文件）'));
    assert.ok(exportSrc.includes('招标文件分册依据'));
    assert.ok(exportSrc.includes('AI 智能分册'));
    assert.ok(exportSrc.includes('AI 继续调整'));
    assert.ok(exportSrc.includes('重新生成'));
    assert.ok(exportSrc.includes('撤销上一步'));
    assert.ok(exportSrc.includes('current_volume_groups'));
    assert.strictEqual(exportSrc.includes('智能拆分为三册'), false, '不应残留硬编码正则预设');
    assert.strictEqual(exportSrc.includes('智能拆分为两册'), false, '不应残留硬编码正则预设');
    assert.strictEqual(exportSrc.includes('三册预设'), false, '不应保留三册正则预设按钮');
    assert.strictEqual(exportSrc.includes('两册预设'), false, '不应保留两册正则预设按钮');
    assert.strictEqual(exportSrc.includes('按顶层每章成册'), false, '不应保留每章成册预设按钮');
    assert.strictEqual(exportSrc.includes('buildPresetVolumeGroups'), false, '应彻底移除前端正则预设函数');
    assert.ok(exportSrc.includes('buildExportVolumeGroupsPayload'));
    assert.ok(exportSrc.includes('volume_groups: effectiveVolumeGroups'));
    assert.ok(exportSrc.includes('formatApi.getVolumePlanContext'));
    assert.ok(exportSrc.includes('formatApi.saveVolumePlan'));
    assert.ok(exportSrc.includes('formatApi.planVolumes'));
    assert.ok(exportSrc.includes('formatApi.exportVolumes'));
    assert.ok(exportSrc.includes('formatApi.download('));
    assert.ok(exportSrc.includes('aiVolumePlanProgress'));
    assert.ok(exportSrc.includes('volumeExportProgress'));
    assert.ok(exportSrc.includes('saved_volume_plan'));
    assert.ok(exportSrc.includes("'volume_plan'"));
    assert.ok(exportSrc.includes("'volume_export'"));
    assert.strictEqual(/<textarea\b/.test(exportSrc), false, 'ExportPage 禁止手写原生 <textarea>');

    const headerSrc = read('components/layout/Header.tsx');
    const sidebarSrc = read('components/layout/Sidebar.tsx');
    const dashboardSrc = read('pages/DashboardPage.tsx');
    for (const [name, src] of [
      ['Header.tsx', headerSrc],
      ['Sidebar.tsx', sidebarSrc],
      ['DashboardPage.tsx', dashboardSrc],
    ] as const) {
      assert.ok(src.includes('volume_plan'), `${name} 应注册 volume_plan 任务感知`);
      assert.ok(src.includes('volume_export'), `${name} 应注册 volume_export 任务感知`);
    }

    // ExportPage 需人工补充项定位清单契约与规范
    assert.ok(exportSrc.includes('pending_manual_items'));
    assert.ok(exportSrc.includes('处需人工补充内容（知识库/企业档案暂无对应真实数据，系统未编造）'));
    assert.ok(exportSrc.includes('前往该章补充'));
    assert.ok(exportSrc.includes('去知识库补充资料'));
    assert.ok(exportSrc.includes('Collapsible'));
    assert.ok(exportSrc.includes('role="status"'));
    assert.strictEqual(/from '\.\.\//.test(exportSrc), false, 'ExportPage 应统一使用 @/ 别名导入');

    assert.ok(settingsPanelSrc.includes("'部队采购标书'"));

    // GeneratePage 已移除旧「常用章节模板」与「部队采购标书（三册）」模板抽屉，收口为 outlineFeedback 快捷补充指令
    assert.strictEqual(
      generateSrc.includes('STRUCTURE_TEMPLATES'),
      false,
      'GeneratePage 不应再包含旧 STRUCTURE_TEMPLATES',
    );
    assert.strictEqual(
      generateSrc.includes('常用章节模板'),
      false,
      'GeneratePage 不应再包含旧「常用章节模板」入口',
    );
    assert.strictEqual(
      generateSrc.includes('部队采购标书（三册）'),
      false,
      '部队采购三册拆册已由导出页承担，GeneratePage 不应保留旧模板入口',
    );
    assert.ok(generateSrc.includes('QUICK_OUTLINE_SUPPLEMENT_CHIPS'));
    assert.ok(generateSrc.includes('快捷补充指令：'));
    assert.ok(generateSrc.includes('补全投标函与声明'));
    assert.ok(generateSrc.includes('补全资格审查材料'));
    assert.ok(generateSrc.includes('补全商务与报价'));
    assert.ok(generateSrc.includes('补全售后服务方案'));
    assert.ok(generateSrc.includes('handleAppendOutlineFeedbackChip(item.instruction'));
    assert.strictEqual(
      (generateSrc.match(/\{quickSupplementChipsBar\}/g) || []).length,
      2,
      'GeneratePage 空态要求区与已有目录重新生成面板均应在 outlineFeedback 输入框下方渲染快捷补充指令栏',
    );
    assert.strictEqual(
      helpGuideSrc.includes('常用章节模板'),
      false,
      'PageHelpGuide 不应残留旧「常用章节模板」文案',
    );
    assert.ok(helpGuideSrc.includes('快捷补充指令'));
    assert.ok(helpGuideSrc.includes('自定义分册'));

    assert.ok(generateSrc.includes('selectedChapterTaskProgressMsg'));
    assert.ok(generateSrc.includes('batchProgress.message'));
    // GeneratePage 消费来自导出页「前往该章补充」的 ?chapterId=&highlight= 参数并在应用一次后清理
    assert.ok(generateSrc.includes("searchParams.get('chapterId')"));
    assert.ok(generateSrc.includes("searchParams.get('highlight')"));
    assert.ok(generateSrc.includes("nextParams.delete('chapterId')"));
    assert.ok(generateSrc.includes("nextParams.delete('highlight')"));
  });
});
