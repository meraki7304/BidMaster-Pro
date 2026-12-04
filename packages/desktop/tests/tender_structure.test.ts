import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  computeScoreCoverageViewMetrics,
  formatCoverageRowScore,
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
});
