import type { Project, ProjectWorkflow } from '../services/api';

export type WorkflowStepNumber = 1 | 2 | 3;
export type WorkflowStepPath = '/interpret' | '/generate' | '/export';
export type WorkflowTargetPath = '/dashboard' | WorkflowStepPath;
export type ProjectBadgeTone = 'neutral' | 'primary' | 'success' | 'warning';

// 颜色字段（color / tint / dotColor）的值是设计令牌引用（var(--…)，定义在 styles/globals.css），
// 供调用方按数据取色写进内联 style；不要再在这里写十六进制色值，也不要对它们做 `${color}55` 式的透明度拼接
// （需要半透明时用 color-mix(in srgb, <color> 33%, transparent)）。新代码优先按 tone 查 lib/tone.ts 的类名。
const STEP_COLORS = {
  interpret: { color: 'var(--primary)', tint: 'var(--primary-soft)' },
  generate: { color: 'var(--success)', tint: 'var(--success-soft)' },
  export: { color: 'var(--teal)', tint: 'var(--teal-soft)' },
} as const;

const DOT_COLORS = {
  neutral: 'var(--muted-foreground)',
  neutralStrong: 'var(--body)',
  primary: 'var(--primary)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  teal: 'var(--teal)',
} as const;

export interface WorkflowStepAccess {
  step: WorkflowStepNumber;
  path: WorkflowStepPath;
  label: string;
  shortLabel: string;
  color: string;
  tint: string;
  unlocked: boolean;
  completed: boolean;
  disabledReason: string;
  statusLabel: string;
}

export interface ProjectWorkflowSummary {
  hasProject: boolean;
  workflow: ProjectWorkflow;
  steps: [WorkflowStepAccess, WorkflowStepAccess, WorkflowStepAccess];
  /** 0=解读阶段, 1=生成阶段, 2=导出阶段, 3=全部完结 */
  currentStageIndex: 0 | 1 | 2 | 3;
  recommendedPath: WorkflowTargetPath;
  highestUnlockedStep: 0 | WorkflowStepNumber;
  canAccessPath: (path: string) => boolean;
  getStep: (step: WorkflowStepNumber) => WorkflowStepAccess;
  getStepByPath: (path: string) => WorkflowStepAccess | null;
}

const EMPTY_WORKFLOW: ProjectWorkflow = {
  has_tender_doc: false,
  has_parsed_doc: false,
  interpret_completed: false,
  has_outline: false,
  total_chapters: 0,
  generated_chapters: 0,
  can_enter_generate: false,
  can_enter_export: false,
};

function resolveProjectWorkflow(project: Project | null): ProjectWorkflow {
  if (!project) return EMPTY_WORKFLOW;
  if (project.workflow) return project.workflow;

  // 兼容旧版服务端未返回 workflow 字段时的保守回退
  const status = project.status;
  const canGenerate = ['outlining', 'generating', 'checking', 'formatting', 'completed', 'archived'].includes(status);
  const canExport = ['generating', 'checking', 'formatting', 'completed', 'archived'].includes(status);
  return {
    has_tender_doc: status !== 'created',
    has_parsed_doc: status !== 'created',
    interpret_completed: canGenerate,
    has_outline: canGenerate,
    total_chapters: 0,
    generated_chapters: canExport ? 1 : 0,
    can_enter_generate: canGenerate,
    can_enter_export: canExport,
  };
}

export function getProjectWorkflowState(project: Project | null): ProjectWorkflowSummary {
  const wf = resolveProjectWorkflow(project);

  if (!project) {
    const steps: [WorkflowStepAccess, WorkflowStepAccess, WorkflowStepAccess] = [
      {
        step: 1,
        path: '/interpret',
        label: '招标解读',
        shortLabel: '解读',
        ...STEP_COLORS.interpret,
        unlocked: false,
        completed: false,
        disabledReason: '请先在「工作台」新建或选择一个投标项目后再进入招标解读',
        statusLabel: '需先建项目',
      },
      {
        step: 2,
        path: '/generate',
        label: '投标生成',
        shortLabel: '生成',
        ...STEP_COLORS.generate,
        unlocked: false,
        completed: false,
        disabledReason: '请先新建或选择一个投标项目，并完成第 1 步「招标解读」后解锁',
        statusLabel: '待解锁',
      },
      {
        step: 3,
        path: '/export',
        label: '标书导出',
        shortLabel: '导出',
        ...STEP_COLORS.export,
        unlocked: false,
        completed: false,
        disabledReason: '请先新建或选择一个投标项目，并完成前序步骤后解锁',
        statusLabel: '待解锁',
      },
    ];
    return {
      hasProject: false,
      workflow: wf,
      steps,
      currentStageIndex: 0,
      recommendedPath: '/dashboard',
      highestUnlockedStep: 0,
      canAccessPath: (path) => !steps.some((s) => s.path === path),
      getStep: (step) => steps[step - 1],
      getStepByPath: (path) => steps.find((s) => s.path === path) || null,
    };
  }

  const step1Completed = wf.interpret_completed || wf.can_enter_generate;
  const step1StatusLabel = step1Completed
    ? '已完成'
    : wf.has_parsed_doc
      ? '待 AI 解读'
      : wf.has_tender_doc
        ? '待解析文件'
        : '待开始';

  const step2Unlocked = wf.can_enter_generate;
  const step2Completed =
    wf.can_enter_export && (wf.total_chapters === 0 || wf.generated_chapters >= wf.total_chapters);
  const step2DisabledReason = step2Unlocked
    ? ''
    : wf.has_parsed_doc
      ? '请先在第 1 步「招标解读」中完成 AI 解读后解锁'
      : wf.has_tender_doc
        ? '请先在第 1 步「招标解读」中解析文件并完成 AI 解读后解锁'
        : '请先完成第 1 步「招标解读」（上传、解析并解读招标文件）后解锁';
  const step2StatusLabel = !step2Unlocked
    ? '待解锁'
    : step2Completed
      ? '已完成'
      : wf.generated_chapters > 0
        ? wf.total_chapters > 0
          ? `已生成 ${wf.generated_chapters}/${wf.total_chapters} 章`
          : '已生成正文'
        : wf.has_outline
          ? '待写正文'
          : '待编排目录';

  const step3Unlocked = wf.can_enter_export;
  const step3Completed =
    step3Unlocked && (project.status === 'completed' || project.status === 'archived');
  const step3DisabledReason = step3Unlocked
    ? ''
    : !step2Unlocked
      ? '请先完成第 1 步「招标解读」与第 2 步「投标生成」后解锁'
      : !wf.has_outline
        ? '请先在第 2 步「投标生成」中编排目录并生成至少 1 个章节正文后解锁'
        : '请先在第 2 步「投标生成」中生成至少 1 个章节正文后解锁';
  const step3StatusLabel = !step3Unlocked
    ? '待解锁'
    : step3Completed
      ? project.status === 'archived'
        ? '已归档'
        : '已完成'
      : '可导出';

  const steps: [WorkflowStepAccess, WorkflowStepAccess, WorkflowStepAccess] = [
    {
      step: 1,
      path: '/interpret',
      label: '招标解读',
      shortLabel: '解读',
      ...STEP_COLORS.interpret,
      unlocked: true,
      completed: step1Completed,
      disabledReason: '',
      statusLabel: step1StatusLabel,
    },
    {
      step: 2,
      path: '/generate',
      label: '投标生成',
      shortLabel: '生成',
      ...STEP_COLORS.generate,
      unlocked: step2Unlocked,
      completed: step2Completed,
      disabledReason: step2DisabledReason,
      statusLabel: step2StatusLabel,
    },
    {
      step: 3,
      path: '/export',
      label: '标书导出',
      shortLabel: '导出',
      ...STEP_COLORS.export,
      unlocked: step3Unlocked,
      completed: step3Completed,
      disabledReason: step3DisabledReason,
      statusLabel: step3StatusLabel,
    },
  ];

  const highestUnlockedStep: WorkflowStepNumber = step3Unlocked ? 3 : step2Unlocked ? 2 : 1;

  let currentStageIndex: 0 | 1 | 2 | 3 = 0;
  let recommendedPath: WorkflowStepPath = '/interpret';

  if (step3Completed) {
    currentStageIndex = 3;
    recommendedPath = step3Unlocked ? '/export' : step2Unlocked ? '/generate' : '/interpret';
  } else if (!step2Unlocked) {
    currentStageIndex = 0;
    recommendedPath = '/interpret';
  } else if (!step3Unlocked) {
    currentStageIndex = 1;
    recommendedPath = '/generate';
  } else if (
    !step2Completed &&
    !['checking', 'formatting'].includes(project.status)
  ) {
    // 已有部分章节正文可提前预览导出，但仍有待生成章节时默认继续推进第 2 步
    currentStageIndex = 1;
    recommendedPath = '/generate';
  } else {
    currentStageIndex = 2;
    recommendedPath = '/export';
  }

  return {
    hasProject: true,
    workflow: wf,
    steps,
    currentStageIndex,
    recommendedPath,
    highestUnlockedStep,
    canAccessPath: (path) => {
      const target = steps.find((s) => s.path === path);
      return target ? target.unlocked : true;
    },
    getStep: (step) => steps[step - 1],
    getStepByPath: (path) => steps.find((s) => s.path === path) || null,
  };
}

export function getProjectDisplayStatus(project: Project): {
  label: string;
  tone: ProjectBadgeTone;
  dotColor: string;
} {
  if (project.status === 'archived') {
    const wf = resolveProjectWorkflow(project);
    if (wf.can_enter_export) {
      return { label: '已完成 · 已归档', tone: 'neutral', dotColor: DOT_COLORS.neutralStrong };
    }
    return { label: '已归档', tone: 'neutral', dotColor: DOT_COLORS.neutral };
  }
  if (project.status === 'created' && project.workflow) {
    if (project.workflow.has_parsed_doc) {
      return { label: '待解读', tone: 'primary', dotColor: DOT_COLORS.primary };
    }
    if (project.workflow.has_tender_doc) {
      return { label: '待解析', tone: 'primary', dotColor: DOT_COLORS.primary };
    }
  }
  // 后端在招标文件解析成功后就把状态推进到 interpreting，AI 解读并未开始；解读完成前按“待解读”展示
  // （真正在跑解读任务时，界面另有任务进度胶囊表达“进行中”）。没有 workflow 字段的旧数据走下方原有兜底。
  if (
    project.status === 'interpreting' &&
    project.workflow &&
    !project.workflow.interpret_completed &&
    project.workflow.has_parsed_doc
  ) {
    return { label: '待解读', tone: 'primary', dotColor: DOT_COLORS.primary };
  }
  if (project.status === 'interpreting' && project.workflow?.interpret_completed) {
    return { label: '已解读', tone: 'primary', dotColor: DOT_COLORS.primary };
  }
  const map: Record<string, { label: string; tone: ProjectBadgeTone; dotColor: string }> = {
    created: { label: '待启动', tone: 'neutral', dotColor: DOT_COLORS.neutral },
    interpreting: { label: '解读中', tone: 'primary', dotColor: DOT_COLORS.primary },
    analyzing: { label: '分析中', tone: 'primary', dotColor: DOT_COLORS.primary },
    outlining: { label: '编排目录', tone: 'success', dotColor: DOT_COLORS.success },
    generating: { label: '生成中', tone: 'success', dotColor: DOT_COLORS.success },
    checking: { label: '检查中', tone: 'warning', dotColor: DOT_COLORS.warning },
    formatting: { label: '导出排版中', tone: 'success', dotColor: DOT_COLORS.teal },
    completed: { label: '已完成', tone: 'success', dotColor: DOT_COLORS.success },
    archived: { label: '已归档', tone: 'neutral', dotColor: DOT_COLORS.neutral },
  };
  return map[project.status] || { label: project.status, tone: 'neutral', dotColor: DOT_COLORS.neutral };
}
