import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  computeOutlineCoverageSignature,
  computeScoreCoverageViewMetrics,
  formatCoverageRowScore,
  formatSavedCoverageTime,
  isSavedScoreCoverageStale,
} from '../renderer/src/utils/tenderStructure';

const rendererSrcRoot = path.resolve(process.cwd(), 'renderer/src');

function readRenderer(relPath: string): string {
  return fs.readFileSync(path.join(rendererSrcRoot, relPath), 'utf8');
}

describe('评分项漏项核对展示指标与分值格式化纯函数', () => {
  it('全有分值且存在缺漏项时按分值口径计算并给出对应状态色阶', () => {
    const metrics = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 84.5,
        covered_score: 84.5,
        total_score: 100,
        has_scores: true,
        covered_items: 12,
        uncovered_items: 2,
        total_items: 14,
      },
      12,
      2,
    );

    assert.equal(metrics.hasScores, true);
    assert.equal(metrics.coveredScore, 84.5);
    assert.equal(metrics.totalScore, 100);
    assert.equal(metrics.missingScore, 15.5);
    assert.equal(metrics.coveredItemsCount, 12);
    assert.equal(metrics.uncoveredItemsCount, 2);
    assert.equal(metrics.totalItemsCount, 14);
    assert.equal(metrics.coverageRateNum, 84.5);
    assert.equal(metrics.rateTone, 'warning');
    assert.equal(metrics.statusBadgeLabel, '待补齐');
  });

  it('全 0 分且 28/31 覆盖时隐藏分值、旧结构返回 0% 自动按项数占比兜底为 90.3% 且徽标为「待补齐」', () => {
    // 兼容旧结构：total_score=0 且后端返回 coverage_rate=0，前端按 28/31 兜底算出 90.3%
    const legacyZeroRate = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 0,
        covered_score: 0,
        total_score: 0,
        covered_items: 28,
        uncovered_items: 3,
        total_items: 31,
      },
      28,
      3,
    );

    assert.equal(legacyZeroRate.hasScores, false);
    assert.equal(legacyZeroRate.coveredScore, 0);
    assert.equal(legacyZeroRate.totalScore, 0);
    assert.equal(legacyZeroRate.missingScore, 0);
    assert.equal(legacyZeroRate.coverageRateNum, 90.3);
    assert.equal(legacyZeroRate.rateTone, 'warning');
    assert.equal(legacyZeroRate.statusBadgeLabel, '待补齐');

    // 新后端已返回正数 90.3 与 has_scores=false 时直接采用后端值
    const backendCalculated = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 90.3,
        covered_score: 0,
        total_score: 0,
        has_scores: false,
      },
      28,
      3,
    );
    assert.equal(backendCalculated.hasScores, false);
    assert.equal(backendCalculated.coverageRateNum, 90.3);
    assert.equal(backendCalculated.rateTone, 'warning');
    assert.equal(backendCalculated.statusBadgeLabel, '待补齐');
  });

  it('31/31 全覆盖时状态为 success / 全部覆盖', () => {
    const fullScored = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 100,
        covered_score: 100,
        total_score: 100,
        has_scores: true,
      },
      31,
      0,
    );
    assert.equal(fullScored.hasScores, true);
    assert.equal(fullScored.missingScore, 0);
    assert.equal(fullScored.coverageRateNum, 100);
    assert.equal(fullScored.rateTone, 'success');
    assert.equal(fullScored.statusBadgeLabel, '全部覆盖');

    const fullUnscoredLegacy = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 0,
        covered_score: 0,
        total_score: 0,
      },
      31,
      0,
    );
    assert.equal(fullUnscoredLegacy.hasScores, false);
    assert.equal(fullUnscoredLegacy.coverageRateNum, 100);
    assert.equal(fullUnscoredLegacy.rateTone, 'success');
    assert.equal(fullUnscoredLegacy.statusBadgeLabel, '全部覆盖');
  });

  it('低覆盖率（<80%）或全未覆盖时状态为 danger / 漏分风险', () => {
    const lowRate = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 72.5,
        covered_score: 72.5,
        total_score: 100,
        has_scores: true,
      },
      7,
      3,
    );
    assert.equal(lowRate.coverageRateNum, 72.5);
    assert.equal(lowRate.rateTone, 'danger');
    assert.equal(lowRate.statusBadgeLabel, '漏分风险');

    const noneCovered = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 0,
        covered_score: 0,
        total_score: 0,
        has_scores: false,
      },
      0,
      12,
    );
    assert.equal(noneCovered.coverageRateNum, 0);
    assert.equal(noneCovered.rateTone, 'danger');
    assert.equal(noneCovered.statusBadgeLabel, '漏分风险');
  });

  it('formatCoverageRowScore 屏蔽 0、无效值与占位符，正确格式化正数分值', () => {
    assert.equal(formatCoverageRowScore(0), null);
    assert.equal(formatCoverageRowScore('0'), null);
    assert.equal(formatCoverageRowScore('0.0'), null);
    assert.equal(formatCoverageRowScore('-'), null);
    assert.equal(formatCoverageRowScore(null), null);
    assert.equal(formatCoverageRowScore(undefined), null);
    assert.equal(formatCoverageRowScore(''), null);
    assert.equal(formatCoverageRowScore(-3), null);
    assert.equal(formatCoverageRowScore(10), '10分');
    assert.equal(formatCoverageRowScore('10'), '10分');
    assert.equal(formatCoverageRowScore('7.5'), '7.5分');
    assert.equal(formatCoverageRowScore(7.5), '7.5分');
  });

  it('GeneratePage 已移除非 AI 自动核对并启用初始未核对态与按需 AI 语义核对', () => {
    const genSrc = readRenderer('pages/GeneratePage.tsx');
    assert.ok(genSrc.includes('computeScoreCoverageViewMetrics'));
    assert.ok(genSrc.includes('formatCoverageRowScore'));
    assert.ok(genSrc.includes('开始 AI 核对'));
    assert.ok(genSrc.includes('重新 AI 核对'));
    assert.ok(genSrc.includes('未核对'));
    assert.ok(
      genSrc.includes('AI 语义核对中，正在对照招标评分细则逐项核对目录漏项...'),
    );
    assert.ok(
      genSrc.includes('目录已调整，请点击下方「重新 AI 核对」更新覆盖结果'),
    );
    assert.ok(
      genSrc.includes(
        '当前未启用目录 AI 模型或调用异常，本次仅按标题规则粗略匹配，建议检查模型配置后点击「重新 AI 核对」。',
      ),
    );
    assert.ok(
      genSrc.includes('evaluateCoverage(projectId, payloadNodes, true, false, true, true)'),
    );
    assert.equal(
      genSrc.includes('evaluateCoverage(projectId, payloadNodes, true, false, true, false)'),
      false,
    );
    assert.equal(
      genSrc.includes('evaluateCoverage(projectId, [], false, true)'),
      false,
    );
    assert.equal(
      genSrc.includes('评分覆盖率已刷新'),
      false,
    );
    assert.equal(
      genSrc.includes('目录已保存，章节列表与评分覆盖诊断已同步'),
      false,
    );
  });

  it('ScoreCoveragePanel 在无分值标书（!hasScores）时隐藏分值列并展示按项数统计提示', () => {
    const genSrc = readRenderer('pages/GeneratePage.tsx');
    const panelStart = genSrc.indexOf('function ScoreCoveragePanel(');
    const panelEnd = genSrc.indexOf('export default function GeneratePage()');
    assert.ok(panelStart > 0 && panelEnd > panelStart, '应定位到 ScoreCoveragePanel 组件源码');
    const panelSrc = genSrc.slice(panelStart, panelEnd);

    // 1) 表头「分值」列与行内分值单元格必须受 hasScores 条件控制，!hasScores 时不渲染整列 '-'
    assert.ok(
      panelSrc.includes('{hasScores && <TableHead className="w-18.5">分值</TableHead>}'),
      '表头分值列必须仅在 hasScores 为真时渲染',
    );
    assert.match(
      panelSrc,
      /\{hasScores\s*&&\s*\(\s*<TableCell className="align-top">\s*\{formattedScore\s*\?\s*\(\s*<Badge variant="primary" className="tabular-nums">\s*\{formattedScore\}\s*<\/Badge>\s*\)\s*:\s*\(\s*<span className="text-xs text-muted-foreground">-<\/span>\s*\)\}\s*<\/TableCell>\s*\)\}/,
      '表体分值单元格必须受 hasScores 控制，且在 hasScores 为真时保留主色 Badge 与 "-" 兜底',
    );
    assert.equal(
      /^\s*<TableHead className="w-18\.5">分值<\/TableHead>/m.test(panelSrc),
      false,
      '不应再无条件渲染分值列表头',
    );

    // 2) 顶部覆盖统计栏在 !hasScores && totalItemsCount > 0 时给出按项数统计说明
    assert.match(
      panelSrc,
      /\{!hasScores\s*&&\s*totalItemsCount\s*>\s*0\s*&&\s*\(\s*<span className="text-muted-foreground">（标书未设单项分值，按项数统计）<\/span>\s*\)\}/,
      '无分值且有评审项时必须在统计栏展示「（标书未设单项分值，按项数统计）」提示',
    );

    // 3) 指标判定逻辑校验：定性无分值、空列表与常规有分值三种情形
    const qualitativeMetrics = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 85.0,
        covered_score: 0,
        total_score: 0,
        has_scores: false,
      },
      17,
      3,
    );
    assert.equal(qualitativeMetrics.hasScores, false);
    assert.equal(qualitativeMetrics.totalItemsCount > 0, true);
    assert.equal(!qualitativeMetrics.hasScores && qualitativeMetrics.totalItemsCount > 0, true);

    const emptyMetrics = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 0,
        covered_score: 0,
        total_score: 0,
        has_scores: false,
        total_items: 0,
      },
      0,
      0,
    );
    assert.equal(emptyMetrics.hasScores, false);
    assert.equal(emptyMetrics.totalItemsCount, 0);
    assert.equal(!emptyMetrics.hasScores && emptyMetrics.totalItemsCount > 0, false);

    const scoredMetrics = computeScoreCoverageViewMetrics(
      {
        coverage_rate: 90,
        covered_score: 90,
        total_score: 100,
        has_scores: true,
      },
      9,
      1,
    );
    assert.equal(scoredMetrics.hasScores, true);
    assert.equal(!scoredMetrics.hasScores && scoredMetrics.totalItemsCount > 0, false);
  });

  it('computeOutlineCoverageSignature 按前序深度优先生成稳定目录签名并忽略空标题', () => {
    const tree = [
      {
        title: ' 第一章 项目概述 ',
        children: [
          { title: '1.1 建设背景', children: [] },
          { title: '   ', children: [{ title: '隐藏父标题下的子节点' }] },
        ],
      },
      {
        title: '第二章 Technical Plan',
        children: [
          {
            title: '2.1 Architecture',
            children: [{ title: '2.1.1 Security Module' }],
          },
        ],
      },
    ];

    assert.equal(
      computeOutlineCoverageSignature(tree),
      '1:第一章 项目概述|2:1.1 建设背景|3:隐藏父标题下的子节点|1:第二章 technical plan|2:2.1 architecture|3:2.1.1 security module',
    );
    assert.equal(computeOutlineCoverageSignature([]), '');
    assert.equal(computeOutlineCoverageSignature([{ title: '' }, { title: '   ' }]), '');

    // 同标题处于不同层级或顺序时签名必须不同
    const flatSameTitles = [
      { title: '第一章 项目概述' },
      { title: '1.1 建设背景' },
    ];
    const nestedSameTitles = [
      { title: '第一章 项目概述', children: [{ title: '1.1 建设背景' }] },
    ];
    assert.notEqual(
      computeOutlineCoverageSignature(flatSameTitles),
      computeOutlineCoverageSignature(nestedSameTitles),
    );
    assert.equal(computeOutlineCoverageSignature([{ title: '子节' }], 2), '2:子节');
  });

  it('isSavedScoreCoverageStale 正确结合服务端标记与目录结构签名判断结果是否过期', () => {
    const nodes = [
      { title: '第一章 商务响应', children: [{ title: '1.1 资质证明' }] },
      { title: '第二章 技术方案', children: [] },
    ];
    const sig = computeOutlineCoverageSignature(nodes);

    // 1) 指纹匹配且服务端未标过期 -> 不过期
    assert.equal(
      isSavedScoreCoverageStale(nodes, { outline_fingerprint: sig, coverage_rate: 92 }, false),
      false,
    );
    assert.equal(
      isSavedScoreCoverageStale(nodes, { outline_fingerprint: sig, coverage_rate: 92 }),
      false,
    );

    // 2) 服务端显式标记过期 -> 直接返回 true（即使指纹一致）
    assert.equal(
      isSavedScoreCoverageStale(nodes, { outline_fingerprint: sig, coverage_rate: 92 }, true),
      true,
    );
    assert.equal(isSavedScoreCoverageStale(nodes, null, true), true);

    // 3) 目录被修改后指纹不匹配 -> 返回 true
    const editedNodes = [
      ...nodes,
      { title: '第三章 售后服务', children: [] },
    ];
    assert.equal(
      isSavedScoreCoverageStale(editedNodes, { outline_fingerprint: sig }, false),
      true,
    );
    assert.equal(
      isSavedScoreCoverageStale(editedNodes, { data: { outline_fingerprint: sig } }, false),
      true,
    );

    // 4) 缺失指纹或空对象且服务端未标过期 -> 返回 false
    assert.equal(isSavedScoreCoverageStale(nodes, { coverage_rate: 88 }, false), false);
    assert.equal(isSavedScoreCoverageStale(nodes, { outline_fingerprint: '' }), false);
    assert.equal(isSavedScoreCoverageStale(nodes, null), false);
    assert.equal(isSavedScoreCoverageStale(nodes, undefined), false);
  });

  it('formatSavedCoverageTime 正确格式化当天、跨天与非法时间值', () => {
    const refNow = new Date(2026, 11, 4, 15, 30, 0); // 2026-12-04 15:30:00 本地时间

    // 同一天仅显示 HH:mm
    const sameDayIso = new Date(2026, 11, 4, 9, 5, 12).toISOString();
    assert.equal(formatSavedCoverageTime(sameDayIso, refNow), '09:05');

    // 跨天显示 MM-DD HH:mm
    const prevDayIso = new Date(2026, 11, 3, 18, 42, 0).toISOString();
    assert.equal(formatSavedCoverageTime(prevDayIso, refNow), '12-03 18:42');

    // 跨年显示 MM-DD HH:mm
    const prevYearIso = new Date(2025, 0, 9, 7, 8, 0).toISOString();
    assert.equal(formatSavedCoverageTime(prevYearIso, refNow), '01-09 07:08');

    // 非法值统一返回 null
    assert.equal(formatSavedCoverageTime(null, refNow), null);
    assert.equal(formatSavedCoverageTime(undefined, refNow), null);
    assert.equal(formatSavedCoverageTime('', refNow), null);
    assert.equal(formatSavedCoverageTime('   ', refNow), null);
    assert.equal(formatSavedCoverageTime('not-a-timestamp', refNow), null);
    assert.equal(formatSavedCoverageTime('123456', refNow), null);
    assert.equal(formatSavedCoverageTime(1733280000000, refNow), null);
    assert.equal(formatSavedCoverageTime({}, refNow), null);
  });

  it('api/Header/Sidebar/DashboardPage/GeneratePage 完整接入 score_coverage_check 异步进度、刷新续接与已落库回显', () => {
    const apiSrc = readRenderer('services/api.ts');
    const headerSrc = readRenderer('components/layout/Header.tsx');
    const sidebarSrc = readRenderer('components/layout/Sidebar.tsx');
    const dashboardSrc = readRenderer('pages/DashboardPage.tsx');
    const genSrc = readRenderer('pages/GeneratePage.tsx');

    // 1) api.ts 契约：getOutline 类型扩展与 evaluateScoreCoverage asyncMode 双传（params + body）
    assert.ok(apiSrc.includes('score_coverage_result?: Record<string, unknown> | null'));
    assert.ok(apiSrc.includes('score_coverage_stale?: boolean'));
    assert.ok(apiSrc.includes('options?: { asyncMode?: boolean }'));
    assert.ok(apiSrc.includes('body.async_mode = true'));
    assert.ok(apiSrc.includes('config.params = { async_mode: true }'));

    // 2) 全局任务路由感知：Header / Sidebar / DashboardPage 均注册 score_coverage_check
    assert.match(headerSrc, /score_coverage_check:\s*'\/generate'/);
    assert.match(headerSrc, /score_coverage_check:\s*'评分项AI核对中'/);
    assert.match(sidebarSrc, /score_coverage_check:\s*'\/generate'/);
    assert.match(
      dashboardSrc,
      /score_coverage_check:\s*\{\s*route:\s*'\/generate',\s*tone:\s*'primary',\s*fallbackLabel:\s*'评分项AI核对中'\s*\}/,
    );

    // 3) GeneratePage.tsx：异步轮询、取消、刷新续接与落库回显
    assert.ok(genSrc.includes('isSavedScoreCoverageStale'));
    assert.ok(genSrc.includes('formatSavedCoverageTime'));
    assert.ok(genSrc.includes('const [coverageTaskId, setCoverageTaskId]'));
    assert.ok(genSrc.includes('const [coverageProgress, setCoverageProgress]'));
    assert.ok(genSrc.includes('const coveragePollTokenRef = useRef(0)'));
    assert.ok(genSrc.includes('const pollScoreCoverageTask = useCallback'));
    assert.ok(genSrc.includes('const handleCancelCoverageTask = useCallback'));
    assert.ok(genSrc.includes("task_type: 'score_coverage_check'"));
    assert.ok(genSrc.includes('{ asyncMode: true }'));
    assert.ok(genSrc.includes("const activeCoverage = activeList.find((t) => t.task_type === 'score_coverage_check')"));
    assert.ok(genSrc.includes('latestByType.score_coverage_check'));
    assert.ok(genSrc.includes('res.data.score_coverage_result'));
    assert.ok(genSrc.includes('res.data.score_coverage_stale'));
    assert.ok(genSrc.includes('handleCancelCoverageTask()'));
    assert.ok(genSrc.includes('aria-label="评分项漏项核对进度"'));
    assert.ok(genSrc.includes('已保存 · {savedTimeLabel}'));
  });
});
