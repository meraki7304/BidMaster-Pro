import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../renderer/src/utils/workflow';
import type { Project, ProjectWorkflow } from '../renderer/src/services/api';

function makeProject(
  overrides: Omit<Partial<Project>, 'workflow'> & { workflow?: Partial<ProjectWorkflow> | undefined } = {},
): Project {
  const defaultWorkflow: ProjectWorkflow = {
    has_tender_doc: false,
    has_parsed_doc: false,
    interpret_completed: false,
    has_outline: false,
    total_chapters: 0,
    generated_chapters: 0,
    partial_chapters: 0,
    can_enter_generate: false,
    can_enter_export: false,
  };
  const hasExplicitWorkflow = 'workflow' in overrides;
  return {
    id: overrides.id ?? 'proj-1',
    name: overrides.name ?? '测试项目',
    status: overrides.status ?? 'created',
    created_at: overrides.created_at ?? '2026-11-29T00:00:00Z',
    workflow: hasExplicitWorkflow
      ? overrides.workflow
        ? { ...defaultWorkflow, ...overrides.workflow }
        : undefined
      : defaultWorkflow,
  };
}

describe('getProjectWorkflowState & getProjectDisplayStatus', () => {
  it('空项目时所有三步均锁定且推荐路径为工作台', () => {
    const wf = getProjectWorkflowState(null);
    assert.strictEqual(wf.hasProject, false);
    assert.strictEqual(wf.highestUnlockedStep, 0);
    assert.strictEqual(wf.recommendedPath, '/dashboard');
    assert.strictEqual(wf.getStep(1).unlocked, false);
    assert.strictEqual(wf.getStep(2).unlocked, false);
    assert.strictEqual(wf.getStep(3).unlocked, false);
    assert.strictEqual(wf.canAccessPath('/interpret'), false);
    assert.strictEqual(wf.canAccessPath('/dashboard'), true);
  });

  it('新建无文档项目仅解锁 Step 1 且状态为待启动', () => {
    const p = makeProject({ status: 'created' });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(1).unlocked, true);
    assert.strictEqual(wf.getStep(1).completed, false);
    assert.strictEqual(wf.getStep(1).statusLabel, '待开始');
    assert.strictEqual(wf.getStep(2).unlocked, false);
    assert.strictEqual(wf.getStep(3).unlocked, false);
    assert.strictEqual(wf.recommendedPath, '/interpret');
    assert.strictEqual(getProjectDisplayStatus(p).label, '待启动');
  });

  it('已上传招标文件但未解析时徽标显示待解析且 Step 1 状态为待解析文件', () => {
    const p = makeProject({
      status: 'created',
      workflow: { has_tender_doc: true, has_parsed_doc: false },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(1).statusLabel, '待解析文件');
    assert.strictEqual(wf.getStep(2).unlocked, false);
    assert.strictEqual(getProjectDisplayStatus(p).label, '待解析');
  });

  it('已解析但未完成 AI 解读时 Step 2 仍锁定且显示待解读', () => {
    const p = makeProject({
      status: 'created',
      workflow: { has_tender_doc: true, has_parsed_doc: true, interpret_completed: false },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(1).statusLabel, '待 AI 解读');
    assert.strictEqual(wf.getStep(2).unlocked, false);
    assert.strictEqual(wf.recommendedPath, '/interpret');
    assert.strictEqual(getProjectDisplayStatus(p).label, '待解读');
  });

  it('解析成功后后端已把状态推进到 interpreting、但尚未完成 AI 解读时显示待解读', () => {
    const p = makeProject({
      status: 'interpreting',
      workflow: { has_tender_doc: true, has_parsed_doc: true, interpret_completed: false },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(1).completed, false);
    assert.strictEqual(wf.getStep(1).statusLabel, '待 AI 解读');
    assert.strictEqual(wf.getStep(2).unlocked, false);
    assert.strictEqual(wf.recommendedPath, '/interpret');
    assert.strictEqual(getProjectDisplayStatus(p).label, '待解读');
    assert.strictEqual(getProjectDisplayStatus(p).tone, 'primary');
  });

  it('旧服务端未返回 workflow 字段时 interpreting 仍按原有兜底显示解读中', () => {
    const p = makeProject({ status: 'interpreting', workflow: undefined });
    assert.strictEqual(getProjectDisplayStatus(p).label, '解读中');
  });

  it('完成有效招标解读后解锁 Step 2 并推荐进入 /generate', () => {
    const p = makeProject({
      status: 'interpreting',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        can_enter_generate: true,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(1).completed, true);
    assert.strictEqual(wf.getStep(2).unlocked, true);
    assert.strictEqual(wf.getStep(2).statusLabel, '待编排目录');
    assert.strictEqual(wf.getStep(3).unlocked, false);
    assert.strictEqual(wf.recommendedPath, '/generate');
    assert.strictEqual(getProjectDisplayStatus(p).label, '已解读');
  });

  it('仅有 partial 草稿章节时不解锁 Step 3', () => {
    const p = makeProject({
      status: 'outlining',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        has_outline: true,
        total_chapters: 4,
        generated_chapters: 0,
        partial_chapters: 2,
        can_enter_generate: true,
        can_enter_export: false,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(2).unlocked, true);
    assert.strictEqual(wf.getStep(3).unlocked, false);
    assert.strictEqual(wf.recommendedPath, '/generate');
  });

  it('生成部分章节时解锁 Step 3 但默认继续推进 /generate', () => {
    const p = makeProject({
      status: 'generating',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        has_outline: true,
        total_chapters: 4,
        generated_chapters: 2,
        can_enter_generate: true,
        can_enter_export: true,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(2).completed, false);
    assert.strictEqual(wf.getStep(2).statusLabel, '已生成 2/4 章');
    assert.strictEqual(wf.getStep(3).unlocked, true);
    assert.strictEqual(wf.getStep(3).completed, false);
    assert.strictEqual(wf.recommendedPath, '/generate');
  });

  it('全部章节生成完成后 Step 2 完结并推荐进入 /export', () => {
    const p = makeProject({
      status: 'generating',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        has_outline: true,
        total_chapters: 3,
        generated_chapters: 3,
        can_enter_generate: true,
        can_enter_export: true,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(2).completed, true);
    assert.strictEqual(wf.getStep(3).unlocked, true);
    assert.strictEqual(wf.getStep(3).statusLabel, '可导出');
    assert.strictEqual(wf.recommendedPath, '/export');
  });

  it('导出完结后 status=completed 使 Step 3 标记已完成且 currentStageIndex=3', () => {
    const p = makeProject({
      status: 'completed',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        has_outline: true,
        total_chapters: 3,
        generated_chapters: 3,
        can_enter_generate: true,
        can_enter_export: true,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(3).unlocked, true);
    assert.strictEqual(wf.getStep(3).completed, true);
    assert.strictEqual(wf.getStep(3).statusLabel, '已完成');
    assert.strictEqual(wf.currentStageIndex, 3);
    assert.strictEqual(wf.recommendedPath, '/export');
    assert.strictEqual(getProjectDisplayStatus(p).label, '已完成');
  });

  it('未解锁 Step 3 即提前归档的项目不再出现 Step 3 既绿勾又锁头矛盾态', () => {
    const p = makeProject({
      status: 'archived',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        has_outline: true,
        total_chapters: 3,
        generated_chapters: 0,
        can_enter_generate: true,
        can_enter_export: false,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(3).unlocked, false);
    assert.strictEqual(wf.getStep(3).completed, false);
    assert.strictEqual(wf.getStep(3).statusLabel, '待解锁');
    assert.strictEqual(wf.currentStageIndex, 1);
    assert.strictEqual(getProjectDisplayStatus(p).label, '已归档');
  });

  it('走完导出后再归档的项目 Step 3 保持已完成且展示为已完成·已归档', () => {
    const p = makeProject({
      status: 'archived',
      workflow: {
        has_tender_doc: true,
        has_parsed_doc: true,
        interpret_completed: true,
        has_outline: true,
        total_chapters: 3,
        generated_chapters: 3,
        can_enter_generate: true,
        can_enter_export: true,
      },
    });
    const wf = getProjectWorkflowState(p);
    assert.strictEqual(wf.getStep(3).unlocked, true);
    assert.strictEqual(wf.getStep(3).completed, true);
    assert.strictEqual(wf.getStep(3).statusLabel, '已归档');
    assert.strictEqual(wf.currentStageIndex, 3);
    assert.strictEqual(getProjectDisplayStatus(p).label, '已完成 · 已归档');
  });

  it('兼容无 workflow 字段的旧服务端项目数据', () => {
    const legacyOutlining = makeProject({ status: 'outlining', workflow: undefined });
    const wfOut = getProjectWorkflowState(legacyOutlining);
    assert.strictEqual(wfOut.getStep(2).unlocked, true);
    assert.strictEqual(wfOut.getStep(3).unlocked, false);

    const legacyCompleted = makeProject({ status: 'completed', workflow: undefined });
    const wfDone = getProjectWorkflowState(legacyCompleted);
    assert.strictEqual(wfDone.getStep(3).unlocked, true);
    assert.strictEqual(wfDone.getStep(3).completed, true);
    assert.strictEqual(wfDone.currentStageIndex, 3);
  });
});
