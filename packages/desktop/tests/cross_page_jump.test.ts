import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildDarkBidLeakJumpRoute,
  buildUnreadyChapterJumpRoute,
} from '../renderer/src/pages/ExportPage';
import {
  buildCheckItemJumpRoute,
  matchChapterFromCheckClues,
  normalizeCheckChapterTitle,
  type ProjectChapterRef,
} from '../renderer/src/pages/CheckPage';
import {
  computeTextareaHighlightScrollTop,
  hasIllustrationPlaceholder,
  matchChapterForJump,
  normalizeGenerateChapterTitle,
  resolvePreviewIllustrationUrl,
  resolveToolDrawerAfterChapterSwitch,
  shouldApplySubsectionGenToEditor,
} from '../renderer/src/pages/GeneratePage';

const SAMPLE_CHAPTERS: ProjectChapterRef[] = [
  {
    id: 'ch-1',
    title: '第一章 项目理解与建设目标',
    subsections: [
      { sub_node_id: 'sub-1-1', title: '1.1 业务背景与痛点分析' },
      { sub_node_id: 'sub-1-2', title: '1.2 建设目标与指标体系' },
    ],
  },
  {
    id: 'ch-2',
    title: '第二章 总体技术架构方案',
    subsections: [
      { sub_node_id: 'sub-2-1', title: '2.1 云原生微服务架构' },
      { sub_node_id: 'sub-2-2', title: '2.2 安全防护与等保三级' },
    ],
  },
  {
    id: 'ch-3',
    title: '第三章 项目实施计划与售后保障',
    subsections: [
      { sub_node_id: 'sub-3-1', title: '3.1 实施进度与里程碑' },
      { sub_node_id: 'sub-3-2', title: '3.2 应急响应与质保承诺' },
    ],
  },
];

describe('D1 跨页整改闭环直达：ExportPage / CheckPage -> GeneratePage', () => {
  it('ExportPage buildDarkBidLeakJumpRoute 携带 chapterId、highlight、drawer=revision 与脱敏修改指令', () => {
    const route = buildDarkBidLeakJumpRoute({
      chapter_id: 'ch-2',
      chapter_title: '第二章 总体技术架构方案',
      field_label: '企业名称',
      matched_text: '星河智联科技有限公司',
    });
    const url = new URL(`http://local${route}`);
    assert.strictEqual(url.pathname, '/generate');
    assert.strictEqual(url.searchParams.get('tab'), 'generate');
    assert.strictEqual(url.searchParams.get('chapterId'), 'ch-2');
    assert.strictEqual(url.searchParams.get('highlight'), '星河智联科技有限公司');
    assert.strictEqual(url.searchParams.get('drawer'), 'revision');
    const rev = url.searchParams.get('revision') || '';
    assert.ok(rev.includes('企业名称'));
    assert.ok(rev.includes('星河智联科技有限公司'));
    assert.ok(rev.includes('脱敏'));

    // 无 chapter_id 时自动回退到 chapterTitle
    const fallbackRoute = buildDarkBidLeakJumpRoute({
      chapter_title: '第二章 总体技术架构方案',
      matched_text: '张三',
    });
    const fallbackUrl = new URL(`http://local${fallbackRoute}`);
    assert.strictEqual(fallbackUrl.searchParams.get('chapterId'), null);
    assert.strictEqual(fallbackUrl.searchParams.get('chapterTitle'), '第二章 总体技术架构方案');
    assert.strictEqual(fallbackUrl.searchParams.get('highlight'), '张三');
    assert.strictEqual(fallbackUrl.searchParams.get('drawer'), 'revision');
  });

  it('ExportPage buildUnreadyChapterJumpRoute 直跳对应未就绪章节正文页', () => {
    const route = buildUnreadyChapterJumpRoute({
      chapter_id: 'ch-3',
      title: '第三章 项目实施计划与售后保障',
    });
    const url = new URL(`http://local${route}`);
    assert.strictEqual(url.pathname, '/generate');
    assert.strictEqual(url.searchParams.get('tab'), 'generate');
    assert.strictEqual(url.searchParams.get('chapterId'), 'ch-3');

    const titleOnlyRoute = buildUnreadyChapterJumpRoute({
      title: '第三章 项目实施计划与售后保障',
    });
    const titleOnlyUrl = new URL(`http://local${titleOnlyRoute}`);
    assert.strictEqual(titleOnlyUrl.searchParams.get('chapterId'), null);
    assert.strictEqual(titleOnlyUrl.searchParams.get('chapterTitle'), '第三章 项目实施计划与售后保障');
  });

  it('CheckPage matchChapterFromCheckClues 与 buildCheckItemJumpRoute 精准匹配章/小节并预填修改建议', () => {
    assert.strictEqual(normalizeCheckChapterTitle('## 第二章 总体技术架构方案（第12页）'), '总体技术架构方案');

    // 命中具体小节（带页码噪声和连接符）
    const matchedSub = matchChapterFromCheckClues(
      ['第二章 总体技术架构方案 · 2.2 安全防护与等保三级（第28页）'],
      SAMPLE_CHAPTERS,
    );
    assert.strictEqual(matchedSub.chapter?.id, 'ch-2');
    assert.strictEqual(matchedSub.subNodeId, 'sub-2-2');

    // 构造直达 URL：携带 chapterId、subNodeId、drawer=revision 与预填整改意见
    const route = buildCheckItemJumpRoute(
      {
        locationClues: ['第二章 总体技术架构方案 · 2.2 安全防护与等保三级（第28页）'],
        requirement: '等保三级测评响应',
        suggestion: '补充三级等保年度复测计划与渗透测试频次说明',
        checkLabel: '合规审查',
      },
      SAMPLE_CHAPTERS,
    );
    const url = new URL(`http://local${route}`);
    assert.strictEqual(url.pathname, '/generate');
    assert.strictEqual(url.searchParams.get('tab'), 'generate');
    assert.strictEqual(url.searchParams.get('chapterId'), 'ch-2');
    assert.strictEqual(url.searchParams.get('subNodeId'), 'sub-2-2');
    assert.strictEqual(url.searchParams.get('drawer'), 'revision');
    const rev = url.searchParams.get('revision') || '';
    assert.ok(rev.includes('合规审查'));
    assert.ok(rev.includes('补充三级等保年度复测计划与渗透测试频次说明'));

    // 当尚未匹配到章节列表时，回退通过 chapterTitle 直达 GeneratePage 由目标页规范化匹配
    const fallbackRoute = buildCheckItemJumpRoute(
      {
        locationClues: ['第四章 运维培训方案'],
        suggestion: '补充驻场运维人员简历与备件清单',
      },
      SAMPLE_CHAPTERS,
    );
    const fallbackUrl = new URL(`http://local${fallbackRoute}`);
    assert.strictEqual(fallbackUrl.searchParams.get('chapterId'), null);
    assert.strictEqual(fallbackUrl.searchParams.get('chapterTitle'), '第四章 运维培训方案');
    assert.strictEqual(fallbackUrl.searchParams.get('drawer'), 'revision');
    assert.ok((fallbackUrl.searchParams.get('revision') || '').includes('驻场运维人员简历'));
  });

  it('GeneratePage matchChapterForJump 支持 chapterId、模糊/规范化 chapterTitle 与 subNodeId 定位', () => {
    assert.strictEqual(normalizeGenerateChapterTitle('第三章：项目实施计划与售后保障（P35）'), '项目实施计划与售后保障');

    // 1. 精确 chapterId
    const byId = matchChapterForJump(SAMPLE_CHAPTERS, { chapterId: 'ch-1' });
    assert.strictEqual(byId.chapter?.id, 'ch-1');
    assert.strictEqual(byId.subNodeId, null);

    // 2. 通过 subNodeId 反查所属章节并保留聚焦小节
    const bySub = matchChapterForJump(SAMPLE_CHAPTERS, { subNodeId: 'sub-3-2' });
    assert.strictEqual(bySub.chapter?.id, 'ch-3');
    assert.strictEqual(bySub.subNodeId, 'sub-3-2');

    // 3. 模糊/规范化 chapterTitle 匹配章节或子小节
    const byFuzzyChapter = matchChapterForJump(SAMPLE_CHAPTERS, {
      chapterTitle: '总体技术架构方案',
    });
    assert.strictEqual(byFuzzyChapter.chapter?.id, 'ch-2');

    const bySubTitle = matchChapterForJump(SAMPLE_CHAPTERS, {
      chapterTitle: '应急响应与质保承诺',
    });
    assert.strictEqual(bySubTitle.chapter?.id, 'ch-3');
    assert.strictEqual(bySubTitle.subNodeId, 'sub-3-2');
  });

  it('GeneratePage computeTextareaHighlightScrollTop 根据行高与换行精确滚屏并执行边界钳位', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `第${i + 1}行：这是用于测试长章节正文滚动定位的示例内容文本。`);
    lines[40] = '第41行：此处命中暗标泄密文本【星河智联科技有限公司】需要高亮并滚入视口。';
    const content = lines.join('\n');
    const matchIdx = content.indexOf('星河智联科技有限公司');
    assert.ok(matchIdx > 0);

    const scrollTop = computeTextareaHighlightScrollTop(content, matchIdx, {
      lineHeightPx: 24,
      clientHeightPx: 420,
      paddingTopPx: 12,
      scrollHeightPx: 2000,
      charsPerLine: 40,
    });
    assert.ok(scrollTop > 500, `期望命中第41行后 scrollTop > 500，实际为 ${scrollTop}`);
    assert.ok(scrollTop <= 2000 - 420, `期望 scrollTop 不超过最大可滚高度，实际为 ${scrollTop}`);

    // 顶部命中返回 0
    const topScroll = computeTextareaHighlightScrollTop(content, 4, {
      lineHeightPx: 24,
      clientHeightPx: 420,
      paddingTopPx: 12,
      scrollHeightPx: 2000,
      charsPerLine: 40,
    });
    assert.strictEqual(topScroll, 0);
  });

  it('GeneratePage resolveToolDrawerAfterChapterSwitch 修复 URL 打开抽屉被切章 effect 重置的 bug', () => {
    // 跨页直达打开 revision / supplement 抽屉时必须保留
    assert.strictEqual(
      resolveToolDrawerAfterChapterSwitch('none', { pendingJumpDrawer: 'revision' }),
      'revision',
    );
    assert.strictEqual(
      resolveToolDrawerAfterChapterSwitch('none', { pendingJumpDrawer: 'supplement' }),
      'supplement',
    );

    // 普通切章时正常重置为 none（除非存在已完成的后台扩写预览）
    assert.strictEqual(
      resolveToolDrawerAfterChapterSwitch('revision', { pendingJumpDrawer: null }),
      'none',
    );
    assert.strictEqual(
      resolveToolDrawerAfterChapterSwitch('expand', {
        pendingJumpDrawer: null,
        hasCompletedExpand: true,
      }),
      'expand',
    );
  });

  it('GeneratePage shouldApplySubsectionGenToEditor 防止切换小节后旧请求串写当前编辑器', () => {
    assert.strictEqual(shouldApplySubsectionGenToEditor('ch-1', 'sub-1-1', 'ch-1', 'sub-1-1'), true);
    // 已切到同章另一小节 B -> 绝不覆盖小节 B 编辑器
    assert.strictEqual(shouldApplySubsectionGenToEditor('ch-1', 'sub-1-1', 'ch-1', 'sub-1-2'), false);
    // 已退出小节回到整章视图 -> 不写小节编辑器
    assert.strictEqual(shouldApplySubsectionGenToEditor('ch-1', 'sub-1-1', 'ch-1', null), false);
    // 已切到另一章 -> 不写
    assert.strictEqual(shouldApplySubsectionGenToEditor('ch-1', 'sub-1-1', 'ch-2', 'sub-1-1'), false);
  });

  it('GeneratePage 单小节聚焦预览仅在该小节自身含 [插图位置] 标记时展示配图', () => {
    const imgUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const plainSub = '## 2.1 云原生微服务架构\n本小节不含插图占位标记。';
    const figSub = '## 2.1 云原生微服务架构\n系统部署拓扑如下：\n[插图位置：云原生微服务架构图]\n架构采用多活部署。';
    const cnFigSub = '## 2.2 安全防护\n【插图位置：纵深防御安全拓扑图】';

    assert.strictEqual(hasIllustrationPlaceholder(plainSub), false);
    assert.strictEqual(hasIllustrationPlaceholder(figSub), true);
    assert.strictEqual(hasIllustrationPlaceholder(cnFigSub), true);

    // 整章模式（isSubsectionMode=false）：照常展示章节配图
    assert.strictEqual(resolvePreviewIllustrationUrl(plainSub, imgUrl, false), imgUrl);
    // 单小节模式（isSubsectionMode=true）：仅含 [插图位置] 标记的小节才展示，避免每个小节重复挂图
    assert.strictEqual(resolvePreviewIllustrationUrl(plainSub, imgUrl, true), '');
    assert.strictEqual(resolvePreviewIllustrationUrl(figSub, imgUrl, true), imgUrl);
    assert.strictEqual(resolvePreviewIllustrationUrl(cnFigSub, imgUrl, true), imgUrl);
  });

  it('页面源码级接线校验：ExportPage / CheckPage / GeneratePage 关键按钮、守卫与配图多版本接口均已接入', () => {
    const pagesDir = path.resolve(process.cwd(), 'renderer/src/pages');
    const exportSrc = fs.readFileSync(path.join(pagesDir, 'ExportPage.tsx'), 'utf-8');
    const checkSrc = fs.readFileSync(path.join(pagesDir, 'CheckPage.tsx'), 'utf-8');
    const generateSrc = fs.readFileSync(path.join(pagesDir, 'GeneratePage.tsx'), 'utf-8');

    // ExportPage：暗标明文泄密「定位脱敏」与未就绪章节「前往补全」
    assert.ok(exportSrc.includes('定位脱敏'), 'ExportPage 应渲染「定位脱敏」按钮');
    assert.ok(exportSrc.includes('前往补全'), 'ExportPage 应渲染「前往补全」按钮');
    assert.ok(exportSrc.includes('buildDarkBidLeakJumpRoute'), 'ExportPage 应调用 buildDarkBidLeakJumpRoute');
    assert.ok(exportSrc.includes('buildUnreadyChapterJumpRoute'), 'ExportPage 应调用 buildUnreadyChapterJumpRoute');

    // CheckPage：顶栏「去修改」指向 /generate?tab=generate，明细项提供「去对应章修改」
    assert.ok(checkSrc.includes("navigate('/generate?tab=generate')"), 'CheckPage 顶栏「去修改」应跳转 /generate?tab=generate');
    assert.ok(checkSrc.includes('去对应章修改'), 'CheckPage 应提供「去对应章修改」按钮');
    assert.ok(checkSrc.includes('buildCheckItemJumpRoute'), 'CheckPage 应调用 buildCheckItemJumpRoute');

    // GeneratePage：URL 参数解析、抽屉防重置意图缓存、单小节切换防串写、持久配图历史/删除/微调重绘
    assert.ok(generateSrc.includes("searchParams.get('chapterTitle')"), 'GeneratePage 应读取 chapterTitle URL 参数');
    assert.ok(generateSrc.includes("searchParams.get('subNodeId')"), 'GeneratePage 应读取 subNodeId URL 参数');
    assert.ok(generateSrc.includes("searchParams.get('revision')"), 'GeneratePage 应读取 revision URL 参数');
    assert.ok(generateSrc.includes('pendingJumpIntentRef'), 'GeneratePage 应使用 pendingJumpIntentRef 防止切章重置抽屉');
    assert.ok(generateSrc.includes('lastChapterEffectIdRef'), 'GeneratePage 应使用 lastChapterEffectIdRef 消除首次挂载同批 commit 竞争');
    assert.ok(
      generateSrc.includes('selectedSubsectionIdRef.current !== reqSubId'),
      'GeneratePage handleGenerateSubsection 应在 isStale 中校验 selectedSubsectionIdRef.current !== reqSubId',
    );
    assert.ok(generateSrc.includes('/illustration/versions'), 'GeneratePage 应接入配图持久历史版本接口');
    assert.ok(generateSrc.includes('移除本章配图'), 'GeneratePage 应提供「移除本章配图」按钮');
    assert.ok(generateSrc.includes('refinement_instruction'), 'GeneratePage 应支持 refinement_instruction 微调重绘');
    assert.ok(generateSrc.includes('previous_prompt'), 'GeneratePage 应传递 previous_prompt 进行迭代微调');
  });
});
