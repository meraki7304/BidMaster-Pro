import { describe, expect, it } from 'bun:test';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../renderer/src/utils/workflow';
import type { Project, ProjectWorkflow } from '../renderer/src/services/api';

function makeProject(
  overrides: Partial<Project> & { workflow?: Partial<ProjectWorkflow> | undefined } = {},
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
    expect(wf.hasProject).toBe(false);
    expect(wf.highestUnlockedStep).toBe(0);
    expect(wf.recommendedPath).toBe('/dashboard');
    expect(wf.getStep(1).unlocked).toBe(false);
    expect(wf.getStep(2).unlocked).toBe(false);
    expect(wf.getStep(3).unlocked).toBe(false);
    expect(wf.canAccessPath('/interpret')).toBe(false);
    expect(wf.canAccessPath('/dashboard')).toBe(true);
  });

  it('新建无文档项目仅解锁 Step 1 且状态为待启动', () => {
    const p = makeProject({ status: 'created' });
    const wf = getProjectWorkflowState(p);
    expect(wf.getStep(1).unlocked).toBe(true);
    expect(wf.getStep(1).completed).toBe(false);
    expect(wf.getStep(1).statusLabel).toBe('待开始');
    expect(wf.getStep(2).unlocked).toBe(false);
    expect(wf.getStep(3).unlocked).toBe(false);
    expect(wf.recommendedPath).toBe('/interpret');
    expect(getProjectDisplayStatus(p).label).toBe('待启动');
  });

  it('已上传招标文件但未解析时徽标显示待解析且 Step 1 状态为待解析文件', () => {
    const p = makeProject({
      status: 'created',
      workflow: { has_tender_doc: true, has_parsed_doc: false },
    });
    const wf = getProjectWorkflowState(p);
    expect(wf.getStep(1).statusLabel).toBe('待解析文件');
    expect(wf.getStep(2).unlocked).toBe(false);
    expect(getProjectDisplayStatus(p).label).toBe('待解析');
  });

  it('已解析但未完成 AI 解读时 Step 2 仍锁定且显示待解读', () => {
    const p = makeProject({
      status: 'created',
      workflow: { has_tender_doc: true, has_parsed_doc: true, interpret_completed: false },
    });
    const wf = getProjectWorkflowState(p);
    expect(wf.getStep(1).statusLabel).toBe('待 AI 解读');
    expect(wf.getStep(2).unlocked).toBe(false);
    expect(wf.recommendedPath).toBe('/interpret');
    expect(getProjectDisplayStatus(p).label).toBe('待解读');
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
    expect(wf.getStep(1).completed).toBe(true);
    expect(wf.getStep(2).unlocked).toBe(true);
    expect(wf.getStep(2).statusLabel).toBe('待编排大纲');
    expect(wf.getStep(3).unlocked).toBe(false);
    expect(wf.recommendedPath).toBe('/generate');
    expect(getProjectDisplayStatus(p).label).toBe('已解读');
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
    expect(wf.getStep(2).unlocked).toBe(true);
    expect(wf.getStep(3).unlocked).toBe(false);
    expect(wf.recommendedPath).toBe('/generate');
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
    expect(wf.getStep(2).completed).toBe(false);
    expect(wf.getStep(2).statusLabel).toBe('已生成 2/4 章');
    expect(wf.getStep(3).unlocked).toBe(true);
    expect(wf.getStep(3).completed).toBe(false);
    expect(wf.recommendedPath).toBe('/generate');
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
    expect(wf.getStep(2).completed).toBe(true);
    expect(wf.getStep(3).unlocked).toBe(true);
    expect(wf.getStep(3).statusLabel).toBe('可导出');
    expect(wf.recommendedPath).toBe('/export');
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
    expect(wf.getStep(3).unlocked).toBe(true);
    expect(wf.getStep(3).completed).toBe(true);
    expect(wf.getStep(3).statusLabel).toBe('已完成');
    expect(wf.currentStageIndex).toBe(3);
    expect(wf.recommendedPath).toBe('/export');
    expect(getProjectDisplayStatus(p).label).toBe('已完成');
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
    expect(wf.getStep(3).unlocked).toBe(false);
    expect(wf.getStep(3).completed).toBe(false);
    expect(wf.getStep(3).statusLabel).toBe('待解锁');
    expect(wf.currentStageIndex).toBe(1);
    expect(getProjectDisplayStatus(p).label).toBe('已归档');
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
    expect(wf.getStep(3).unlocked).toBe(true);
    expect(wf.getStep(3).completed).toBe(true);
    expect(wf.getStep(3).statusLabel).toBe('已归档');
    expect(wf.currentStageIndex).toBe(3);
    expect(getProjectDisplayStatus(p).label).toBe('已完成 · 已归档');
  });

  it('兼容无 workflow 字段的旧服务端项目数据', () => {
    const legacyOutlining = makeProject({ status: 'outlining', workflow: undefined });
    const wfOut = getProjectWorkflowState(legacyOutlining);
    expect(wfOut.getStep(2).unlocked).toBe(true);
    expect(wfOut.getStep(3).unlocked).toBe(false);

    const legacyCompleted = makeProject({ status: 'completed', workflow: undefined });
    const wfDone = getProjectWorkflowState(legacyCompleted);
    expect(wfDone.getStep(3).unlocked).toBe(true);
    expect(wfDone.getStep(3).completed).toBe(true);
    expect(wfDone.currentStageIndex).toBe(3);
  });
});
