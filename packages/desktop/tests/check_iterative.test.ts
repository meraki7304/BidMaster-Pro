import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  TARGETABLE_RECHECK_CHECKS,
  appendUploadRoundRecord,
  buildComparisonSummaryBannerText,
  buildUploadRoundRecordFromResult,
  extractProblemCheckTypes,
  normalizeRevisionComparison,
  resolveDefaultRecheckSelection,
  toggleRecheckCheckType,
  type CheckType,
  type UploadCheckRound,
} from '../renderer/src/pages/CheckPage';

describe('CheckPage C6 多轮整改复检与消缺对比辅助逻辑', () => {
  it('extractProblemCheckTypes 精准提取高/中风险、未评估与执行失败子项，忽略通过、不适用与跳过项', () => {
    const round1Payload = {
      success: true,
      scope: 'full_check',
      data: {
        compliance: {
          success: true,
          evaluation_status: 'evaluated',
          risk_level: 'low',
          data: {
            items: [{ requirement: '工期要求', status: 'compliant' }],
            risk_level: 'low',
            evaluation_status: 'evaluated',
          },
        },
        signature: {
          success: true,
          evaluation_status: 'evaluated',
          risk_level: 'high',
          data: {
            checks: [{ check_name: '法人签字核查', status: 'fail' }],
            risk_level: 'high',
            evaluation_status: 'evaluated',
          },
        },
        pricing: {
          success: true,
          evaluation_status: 'evaluated',
          risk_level: 'medium',
          data: {
            checks: [{ check_name: '安全区间核查', status: 'warning' }],
            risk_level: 'medium',
            evaluation_status: 'evaluated',
          },
        },
        doc_integrity: {
          success: false,
          error: '执行超时',
          evaluation_status: 'unevaluated',
          risk_level: 'unrated',
          data: { evaluation_status: 'unevaluated', risk_level: 'unrated', execution_failed: true },
        },
        mandatory: {
          success: true,
          skipped: true,
          data: null,
          error: '未提供招标文件，已跳过该比对项',
        },
        joint_bid: {
          success: true,
          evaluation_status: 'not_applicable',
          risk_level: 'not_applicable',
          data: { evaluation_status: 'not_applicable', risk_level: 'not_applicable' },
        },
      },
    };

    const problems = extractProblemCheckTypes(round1Payload, 'fullCheck');
    assert.deepStrictEqual(problems, ['signature', 'pricing', 'docIntegrity']);
  });

  it('extractProblemCheckTypes 优先规范化后端返回的 problem_checks 并过滤聚合伪类型', () => {
    const raw = {
      problem_checks: ['signature', 'mandatory', 'pricing_logic', 'selfcheck', 'riskScore', 'signature'],
    };
    assert.deepStrictEqual(extractProblemCheckTypes(raw, 'fullCheck'), [
      'signature',
      'mandatoryReq',
      'pricingLogic',
    ]);
  });

  it('extractProblemCheckTypes 支持单项检查失败结果识别', () => {
    const singleFail = {
      success: true,
      data: {
        checks: [{ check_name: '保证金金额核查', status: 'fail' }],
        risk_level: 'high',
        evaluation_status: 'evaluated',
      },
    };
    assert.deepStrictEqual(extractProblemCheckTypes(singleFail, 'deposit'), ['deposit']);

    const singlePass = {
      success: true,
      data: {
        checks: [{ check_name: '保证金金额核查', status: 'pass' }],
        risk_level: 'low',
        evaluation_status: 'evaluated',
      },
    };
    assert.deepStrictEqual(extractProblemCheckTypes(singlePass, 'deposit'), []);
  });

  it('normalizeRevisionComparison 与 buildComparisonSummaryBannerText 正确解析外部 comparison 与项目 previous_round_diff', () => {
    assert.strictEqual(normalizeRevisionComparison({ has_previous: false }), null);

    const externalRecheck = {
      scope: 'targeted_recheck',
      comparison: {
        has_previous: true,
        resolved_checks: ['signature'],
        persisting_checks: ['pricing'],
        regressed_checks: [],
        newly_evaluated_checks: ['deposit'],
        not_rechecked_checks: ['compliance'],
        unverified_previous_problem_checks: ['qualification'],
        counts: {
          resolved_checks: 1,
          persisting_checks: 1,
          regressed_checks: 0,
          newly_evaluated_checks: 1,
          resolved_items: 1,
          persisting_items: 2,
          new_items: 0,
          remaining_items: 2,
        },
        resolved_items: [{ check_type: 'signature', title: '法定代表人签字核查' }],
        persisting_items: [
          { check_type: 'pricing', title: '最高限价核查' },
          { check_type: 'pricing', title: '报价安全区间核查' },
        ],
        new_items: [],
      },
    };

    const parsed = normalizeRevisionComparison(externalRecheck);
    assert.ok(parsed);
    assert.deepStrictEqual(parsed.resolved_checks, ['signature']);
    assert.deepStrictEqual(parsed.persisting_checks, ['pricing']);
    assert.deepStrictEqual(parsed.not_rechecked_checks, ['compliance']);
    assert.deepStrictEqual(parsed.unverified_previous_problem_checks, ['qualification']);
    assert.strictEqual(parsed.remaining_items.length, 2);
    assert.strictEqual(
      buildComparisonSummaryBannerText(parsed),
      '已消缺 1 项 · 待继续优化 1 项 · 新增风险 0 项',
    );

    const projectSingleResp = {
      previous_round_diff: {
        has_previous: true,
        resolved_checks: ['signature'],
        persisting_checks: [],
        regressed_checks: ['compliance'],
      },
    };
    const parsedProj = normalizeRevisionComparison(projectSingleResp);
    assert.ok(parsedProj);
    assert.strictEqual(
      buildComparisonSummaryBannerText(parsedProj),
      '已消缺 1 项 · 待继续优化 0 项 · 新增风险 1 项',
    );
  });

  it('多轮记录维护、默认复检子项推荐与多选切换逻辑稳定', () => {
    const r1 = buildUploadRoundRecordFromResult(
      {
        round_no: 1,
        scope: 'full_check',
        bid_filename: 'bid_v1.docx',
        tender_filename: 'tender.docx',
        problem_checks: ['signature', 'pricing', 'qualification'],
        data: { signature: {}, pricing: {}, qualification: {}, compliance: {} },
      },
      { checkType: 'fullCheck', existingRounds: [] },
    );
    assert.strictEqual(r1.roundNo, 1);
    assert.strictEqual(r1.scope, 'full_check');
    assert.deepStrictEqual(r1.problemChecks, ['signature', 'pricing', 'qualification']);

    const r2 = buildUploadRoundRecordFromResult(
      {
        round_no: 2,
        scope: 'targeted_recheck',
        bid_filename: 'bid_v2.docx',
        tender_filename: 'tender.docx',
        tender_reused: true,
        check_types: ['signature', 'pricing'],
        problem_checks: ['pricing'],
        comparison: {
          has_previous: true,
          resolved_checks: ['signature'],
          persisting_checks: ['pricing'],
          regressed_checks: [],
          unverified_previous_problem_checks: ['qualification'],
        },
        data: { signature: {}, pricing: {} },
      },
      { checkType: 'fullCheck', existingRounds: [r1] },
    );
    assert.strictEqual(r2.roundNo, 2);
    assert.strictEqual(r2.scope, 'targeted_recheck');
    assert.strictEqual(r2.tenderReused, true);

    // 默认推荐复检项 = 本轮仍未解决的问题项 + 上轮尚未复核的历史问题项
    assert.deepStrictEqual(resolveDefaultRecheckSelection(r2), ['pricing', 'qualification']);

    let rounds: UploadCheckRound[] = [];
    rounds = appendUploadRoundRecord(rounds, r2);
    rounds = appendUploadRoundRecord(rounds, r1);
    assert.deepStrictEqual(
      rounds.map((r) => r.roundNo),
      [1, 2],
    );

    // 同轮号覆盖去重
    const r2Updated = { ...r2, bidFilename: 'bid_v2_updated.docx' };
    rounds = appendUploadRoundRecord(rounds, r2Updated);
    assert.strictEqual(rounds.length, 2);
    assert.strictEqual(rounds[1].bidFilename, 'bid_v2_updated.docx');

    // 自定义多选复检切换
    let selected: CheckType[] = ['pricing'];
    selected = toggleRecheckCheckType(selected, 'signature');
    assert.deepStrictEqual(selected, ['pricing', 'signature']);
    selected = toggleRecheckCheckType(selected, 'pricing');
    assert.deepStrictEqual(selected, ['signature']);

    assert.strictEqual(TARGETABLE_RECHECK_CHECKS.length, 15);
    assert.ok(TARGETABLE_RECHECK_CHECKS.includes('signature'));
    assert.ok(TARGETABLE_RECHECK_CHECKS.includes('pricing'));
  });

  it('CheckPage.tsx 已接入免重传复检面板、消缺对比横幅并直接使用默认导入 api', () => {
    const checkPageSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'renderer/src/pages/CheckPage.tsx'),
      'utf8',
    );
    assert.ok(checkPageSrc.includes('/check/upload-recheck/'), '应通过默认 api 调用 /check/upload-recheck');
    assert.ok(checkPageSrc.includes('/compare'), '应通过默认 api 调用项目 /compare 接口');
    assert.ok(checkPageSrc.includes('上传修改稿继续复检（免重传招标书）'), '应包含免重传复检面板标题');
    assert.ok(checkPageSrc.includes('仅复检上轮问题项'), '应包含一键复检上轮问题项快捷按钮');
    assert.ok(checkPageSrc.includes('整改消缺对比'), '应包含双模式通用整改消缺对比横幅');
    assert.ok(checkPageSrc.includes("fullRaw.scope === 'targeted_recheck'"), '应严格区分定向复检不构成全量放行');
  });
});
