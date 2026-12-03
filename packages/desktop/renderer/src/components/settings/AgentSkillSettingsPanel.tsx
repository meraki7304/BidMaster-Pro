import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Bot,
  Save,
  RotateCcw,
  CheckCircle2,
  XCircle,
  SlidersHorizontal,
  Layers,
  Search,
  Eye,
  Plus,
  X,
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Cpu,
  FileText,
  RefreshCw,
  Sparkles,
  AlertTriangle,
} from 'lucide-react';
import {
  llmApi,
  skillApi,
  getApiErrorMessage,
  type AgentModelConfig,
  type ModelProviderItem,
  type SkillDetail,
  type SkillSummary,
} from '../../services/api';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { Spinner } from '@/components/ui/spinner';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Badge, BadgeButton } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty, EmptyDescription } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import {
  SELECT_EMPTY_VALUE,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from '@/components/ui/select';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cn, focusRing } from '@/lib/utils';

export type AgentSkillPanelView = 'agents' | 'skills';

export interface AgentSkillSettingsPanelProps {
  agents: AgentModelConfig[];
  skills: SkillSummary[];
  /** 智能体/技能列表加载中（用于区分加载中与真正为空） */
  loading?: boolean;
  /** 智能体/技能列表加载失败信息 */
  loadError?: string | null;
  hubProviders: ModelProviderItem[];
  defaultLlmProviderId: string;
  defaultLlmModel: string;
  initialView?: AgentSkillPanelView;
  onViewChange?: (view: AgentSkillPanelView) => void;
  onAgentsChange: (nextAgents: AgentModelConfig[]) => void;
  onRefreshAll?: () => Promise<void>;
  onNavigateToLlm?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

interface NormalizedAgentConfig {
  name: string;
  display_name: string;
  description: string;
  provider_id: string;
  model: string;
  temperature: number;
  top_p: number | null;
  max_tokens: number;
  context_window: number;
  memory_window: number;
  max_iterations: number;
  enable_project_context: boolean;
  custom_instructions: string;
  system_prompt: string;
  default_system_prompt: string;
  skills: string[];
  default_skills: string[];
  skills_customized: boolean;
  enabled: boolean;
}

const MAX_TOKENS_PRESETS = [1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072] as const;

const CONTEXT_WINDOW_PRESETS: Array<{ value: number; label: string }> = [
  { value: 0, label: '跟随模型默认上限（推荐）' },
  { value: 16384, label: '16K (16,384 Tokens)' },
  { value: 32768, label: '32K (32,768 Tokens)' },
  { value: 65536, label: '64K (65,536 Tokens)' },
  { value: 131072, label: '128K (131,072 Tokens)' },
  { value: 262144, label: '256K (262,144 Tokens)' },
];

const CONTEXT_WINDOW_PRESET_VALUES = new Set(CONTEXT_WINDOW_PRESETS.map((p) => p.value));

const TOP_P_PRESETS = [0.95, 0.9, 0.8, 0.7] as const;

const DEFAULT_MAX_ITERATIONS_BY_AGENT: Record<string, number> = {
  interpret: 10,
  outline: 8,
  content: 15,
  check: 10,
  final_check: 8,
  format: 6,
  export: 5,
};

const AGENT_RECOMMENDATION_HINTS: Record<string, string> = {
  interpret: '推荐逻辑推理强、支持长文档阅读的模型',
  outline: '推荐综合规划能力强的对话模型',
  content: '推荐中文写作流畅、支持长文本输出的模型',
  check: '推荐严谨细致、指令遵循度高的模型',
  final_check: '推荐综合判断严谨的强推理模型',
};

const CUSTOM_INSTRUCTION_EXAMPLES: Array<{ label: string; text: string }> = [
  {
    label: '严禁编造资质业绩',
    text: '严禁编造我方未具备的企业资质、人员证书或历史业绩；若资料缺失，统一使用【待补：具体项】标注。',
  },
  {
    label: '金额保留两位小数',
    text: '所有涉及报价、预算及工期的数据须前后一致，金额统一保留两位小数并注明含税口径。',
  },
  {
    label: '突出本地售后优势',
    text: '技术与服务方案应重点突出 7×24 小时本地化售后支持、快速应急响应与专属项目经理负责制。',
  },
  {
    label: '严谨书面语风格',
    text: '全文采用客观严谨的招投标正式书面语，紧扣评分标准逐项应答，避免空泛夸大表述。',
  },
];

const SKILL_CN_NAMES: Record<string, string> = {
  tender_interpret: '招标文件全面解读',
  key_points_extract: '核心要点与评分提取',
  scoring_matrix: '评分标准矩阵拆解',
  risk_alert: '废标风险预警分析',
  interpret_export: '解读报告导出',
  outline_gen: '投标目录智能生成',
  structure_template: '标书结构模板匹配',
  score_coverage: '评分点覆盖率核验',
  mandatory_req_extract: '实质性星标条款提取',
  content_gen: '章节正文智能撰写',
  content_expand: '章节内容深度扩写',
  knowledge_assist: '企业知识库检索辅助',
  multi_agent_pipeline: '多智能体流水线编排',
  ai_image: '章节 AI 配图',
  compliance_check: '商务与技术合规审查',
  pricing_check: '报价合规性核查',
  pricing_logic_check: '报价算术与逻辑校验',
  disqualification_check: '废标项专项排查',
  qualification_check: '资格条件响应检查',
  fit_score: '标书综合匹配度评分',
  selfcheck_list: '投标前自查清单',
  deposit_check: '投标保证金条款核查',
  signature_check: '签字盖章规范检查',
  validity_check: '投标有效期与工期核查',
  consistency_check: '前后文一致性核对',
  duplicate_check: '文本重复率检测',
  doc_integrity: '文档结构完整性检查',
  mandatory_req_check: '实质性条款逐条核验',
  whitelist_filter: '敏感词与白名单过滤',
  check_report_export: '合规审查报告导出',
  ai_text_check: 'AI 生成痕迹检测',
  risk_score: '综合风险等级评估',
  cross_check: '跨章节数据交叉比对',
  sample_report_check: '检测报告与样品核查',
  joint_bid_check: '联合体投标规范核查',
  ebid_submit_check: '电子标书上传规范检查',
  full_check: '标书全面体检',
  docx_format: 'Word 自动排版美化',
  pdf_export: 'PDF 格式转换导出',
  bid_docx_export: '完整标书 Word 组装导出',
  bid_package: '投标文件打包归档',
  revision: '修订留痕前后对比',
  news_crawler: '招投标资讯采集',
  ai_semantic_filter: '标讯 AI 语义筛选',
  notification: '标讯消息推送通知',
};

function getSkillCnName(skillName: string): string {
  return SKILL_CN_NAMES[skillName] || skillName;
}

const SKILL_NAME_AGENT_FALLBACK_MAP: Record<string, string> = {
  full_check: 'final_check',
  outline_gen: 'outline',
  structure_template: 'outline',
  score_coverage: 'outline',
  mandatory_req_extract: 'interpret',
  bid_docx_export: 'export',
  pdf_export: 'export',
  bid_package: 'export',
  docx_format: 'format',
  revision: 'format',
};

const SKILL_CATEGORY_AGENT_FALLBACK_MAP: Record<string, string> = {
  interpret: 'interpret',
  outline: 'outline',
  generate: 'content',
  content: 'content',
  check: 'check',
  final_check: 'final_check',
  format: 'format',
  export: 'export',
};

function resolveSkillAgentKey(skill: SkillSummary): string | null {
  if (skill.agent_key !== undefined) {
    return skill.agent_key || null;
  }
  if (skill.name in SKILL_NAME_AGENT_FALLBACK_MAP) {
    return SKILL_NAME_AGENT_FALLBACK_MAP[skill.name];
  }
  const cat = (skill.category || '').trim().toLowerCase();
  return SKILL_CATEGORY_AGENT_FALLBACK_MAP[cat] || null;
}

function dedupeStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = String(raw || '').trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeAgentConfig(agent: AgentModelConfig, allSkills: SkillSummary[]): NormalizedAgentConfig {
  const defaultSkills = Array.isArray(agent.default_skills)
    ? dedupeStrings(agent.default_skills)
    : dedupeStrings(allSkills.filter((s) => resolveSkillAgentKey(s) === agent.name).map((s) => s.name));

  let activeSkills: string[];
  if (Array.isArray(agent.skills)) {
    const cleaned = dedupeStrings(agent.skills);
    if (cleaned.length > 0 || agent.skills_customized === true || defaultSkills.length === 0) {
      activeSkills = cleaned;
    } else {
      activeSkills = [...defaultSkills];
    }
  } else {
    activeSkills = [...defaultSkills];
  }

  const defaultPrompt = typeof agent.default_system_prompt === 'string' ? agent.default_system_prompt : '';
  const rawSystemPrompt = typeof agent.system_prompt === 'string' ? agent.system_prompt : '';
  const effectiveSystemPrompt = rawSystemPrompt.trim() ? rawSystemPrompt : defaultPrompt;

  const parsedTopP =
    typeof agent.top_p === 'number' && Number.isFinite(agent.top_p) ? Number(agent.top_p) : null;
  const parsedContextWindow =
    typeof agent.context_window === 'number' && Number.isFinite(agent.context_window)
      ? Math.max(0, Math.round(agent.context_window))
      : 0;
  const parsedMemoryWindow =
    typeof agent.memory_window === 'number' && Number.isFinite(agent.memory_window)
      ? Math.min(50, Math.max(0, Math.round(agent.memory_window)))
      : 10;
  const fallbackIter = DEFAULT_MAX_ITERATIONS_BY_AGENT[agent.name] ?? 10;
  const parsedMaxIterations =
    typeof agent.max_iterations === 'number' && Number.isFinite(agent.max_iterations)
      ? Math.min(30, Math.max(1, Math.round(agent.max_iterations)))
      : fallbackIter;

  return {
    name: agent.name,
    display_name: agent.display_name || agent.name,
    description: agent.description || '',
    provider_id: agent.provider_id || '',
    model: agent.model || '',
    temperature: typeof agent.temperature === 'number' && Number.isFinite(agent.temperature) ? agent.temperature : 0.3,
    top_p: parsedTopP,
    max_tokens: typeof agent.max_tokens === 'number' && Number.isFinite(agent.max_tokens) ? agent.max_tokens : 4096,
    context_window: parsedContextWindow,
    memory_window: parsedMemoryWindow,
    max_iterations: parsedMaxIterations,
    enable_project_context: agent.enable_project_context !== false,
    custom_instructions: typeof agent.custom_instructions === 'string' ? agent.custom_instructions : '',
    system_prompt: effectiveSystemPrompt,
    default_system_prompt: defaultPrompt,
    skills: activeSkills,
    default_skills: defaultSkills,
    skills_customized: Boolean(agent.skills_customized),
    enabled: agent.enabled !== false,
  };
}

function areStringListsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isSameAgentConfig(a: NormalizedAgentConfig, b: NormalizedAgentConfig): boolean {
  return (
    a.provider_id === b.provider_id &&
    a.model === b.model &&
    a.temperature === b.temperature &&
    a.top_p === b.top_p &&
    a.max_tokens === b.max_tokens &&
    a.context_window === b.context_window &&
    a.memory_window === b.memory_window &&
    a.max_iterations === b.max_iterations &&
    a.enable_project_context === b.enable_project_context &&
    a.custom_instructions === b.custom_instructions &&
    a.system_prompt.trim() === b.system_prompt.trim() &&
    a.enabled === b.enabled &&
    areStringListsEqual(a.skills, b.skills)
  );
}

function formatContextWindowBadge(tokens: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens % 1024 === 0) {
    return `${tokens / 1024}K 上下文`;
  }
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}K 上下文`;
  }
  return `${tokens} 上下文`;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export default function AgentSkillSettingsPanel({
  agents,
  skills,
  loading = false,
  loadError = null,
  hubProviders,
  defaultLlmProviderId,
  defaultLlmModel,
  initialView = 'agents',
  onViewChange,
  onAgentsChange,
  onRefreshAll,
  onNavigateToLlm,
  onDirtyChange,
}: AgentSkillSettingsPanelProps) {
  const [activeView, setActiveView] = useState<AgentSkillPanelView>(initialView);
  const [selectedAgentName, setSelectedAgentName] = useState<string>(() => agents[0]?.name || '');
  const [dirtyDrafts, setDirtyDrafts] = useState<Record<string, NormalizedAgentConfig>>({});
  const [numericDrafts, setNumericDrafts] = useState<Record<string, string>>({});
  const [savingAgentName, setSavingAgentName] = useState<string>('');
  const [resettingAll, setResettingAll] = useState(false);
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [confirmDisableAgentName, setConfirmDisableAgentName] = useState<string>('');
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  // 单个智能体保存结果显示在底部保存栏旁（表单较长，顶部提示用户看不到）
  const [agentSaveFeedback, setAgentSaveFeedback] = useState<{
    agentName: string;
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // 编辑态辅助 UI 状态
  const [advancedExpanded, setAdvancedExpanded] = useState<Record<string, boolean>>({});
  const [customModelAgent, setCustomModelAgent] = useState<string>('');
  const [customModelInput, setCustomModelInput] = useState<string>('');
  const [customMaxTokensMode, setCustomMaxTokensMode] = useState<Record<string, boolean>>({});
  const [customTopPMode, setCustomTopPMode] = useState<Record<string, boolean>>({});
  const [customContextMode, setCustomContextMode] = useState<Record<string, boolean>>({});
  const [promptExpanded, setPromptExpanded] = useState<Record<string, boolean>>({});
  const [showSkillPicker, setShowSkillPicker] = useState(false);
  const [skillPickerQuery, setSkillPickerQuery] = useState('');

  // 「全部 Skill 库」视图筛选状态
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryAgentFilter, setLibraryAgentFilter] = useState<string>('all');

  // Skill 详情弹窗状态（两个视图共用）
  const [viewingSkillSummary, setViewingSkillSummary] = useState<SkillSummary | null>(null);
  const [viewingSkillDetail, setViewingSkillDetail] = useState<SkillDetail | null>(null);
  const [viewingSkillLoading, setViewingSkillLoading] = useState(false);
  const [viewingSkillError, setViewingSkillError] = useState<string | null>(null);
  const skillDetailReqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasAnyDirtyDraft = Object.keys(dirtyDrafts).length > 0;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    onDirtyChangeRef.current?.(hasAnyDirtyDraft);
  }, [hasAnyDirtyDraft]);

  useEffect(() => {
    return () => {
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const getNumDraftKey = (agentName: string, field: string) => `${agentName}:${field}`;

  const clearAgentNumericDrafts = (agentName: string) => {
    const prefix = `${agentName}:`;
    setNumericDrafts((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) {
          changed = true;
        } else {
          next[k] = v;
        }
      }
      return changed ? next : prev;
    });
  };

  useEffect(() => {
    setActiveView(initialView);
  }, [initialView]);

  useEffect(() => {
    if (agents.length === 0) return;
    setSelectedAgentName((prev) => (prev && agents.some((a) => a.name === prev) ? prev : agents[0].name));
  }, [agents]);

  const savedAgentMap = useMemo(() => {
    const map = new Map<string, NormalizedAgentConfig>();
    for (const agent of agents) {
      map.set(agent.name, normalizeAgentConfig(agent, skills));
    }
    return map;
  }, [agents, skills]);

  const skillByName = useMemo(() => {
    const map = new Map<string, SkillSummary>();
    for (const s of skills) {
      map.set(s.name, s);
    }
    return map;
  }, [skills]);

  const agentDisplayNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) {
      map.set(a.name, a.display_name || a.name);
    }
    return map;
  }, [agents]);

  const getEffectiveAgent = (agentName: string): NormalizedAgentConfig | null => {
    const saved = savedAgentMap.get(agentName);
    if (!saved) return null;
    return dirtyDrafts[agentName] ?? saved;
  };

  const isAgentDirty = (agentName: string): boolean => {
    const draft = dirtyDrafts[agentName];
    const saved = savedAgentMap.get(agentName);
    if (!draft || !saved) return false;
    return !isSameAgentConfig(draft, saved);
  };

  // 计算每个 Skill 当前被哪些智能体启用（基于当前生效配置，实时联动展示）
  const enabledAgentsBySkill = useMemo(() => {
    const map = new Map<string, Array<{ name: string; display_name: string; enabled: boolean }>>();
    for (const agent of agents) {
      const saved = savedAgentMap.get(agent.name);
      if (!saved) continue;
      const effective = dirtyDrafts[agent.name] ?? saved;
      for (const skillName of effective.skills) {
        const list = map.get(skillName) || [];
        list.push({
          name: effective.name,
          display_name: effective.display_name,
          enabled: effective.enabled,
        });
        map.set(skillName, list);
      }
    }
    return map;
  }, [agents, savedAgentMap, dirtyDrafts]);

  const updateAgentDraft = (
    agentName: string,
    updater: (prev: NormalizedAgentConfig) => NormalizedAgentConfig,
  ) => {
    const saved = savedAgentMap.get(agentName);
    if (!saved) return;
    // 再次编辑后，上一次的保存结果已过期
    setAgentSaveFeedback((prev) => (prev && prev.agentName === agentName ? null : prev));
    setDirtyDrafts((prev) => {
      const base = prev[agentName] ?? saved;
      const next = updater(base);
      if (isSameAgentConfig(next, saved)) {
        if (!(agentName in prev)) return prev;
        const copy = { ...prev };
        delete copy[agentName];
        return copy;
      }
      return { ...prev, [agentName]: next };
    });
  };

  const discardAgentDraft = (agentName: string) => {
    setDirtyDrafts((prev) => {
      if (!(agentName in prev)) return prev;
      const copy = { ...prev };
      delete copy[agentName];
      return copy;
    });
    clearAgentNumericDrafts(agentName);
    setConfirmDisableAgentName((prev) => (prev === agentName ? '' : prev));
    setCustomMaxTokensMode((prev) => ({ ...prev, [agentName]: false }));
    setCustomTopPMode((prev) => ({ ...prev, [agentName]: false }));
    setCustomContextMode((prev) => ({ ...prev, [agentName]: false }));
    if (customModelAgent === agentName) {
      setCustomModelAgent('');
      setCustomModelInput('');
    }
  };

  const handleSwitchView = (nextView: AgentSkillPanelView) => {
    setActiveView(nextView);
    onViewChange?.(nextView);
  };

  const handleSelectAgent = (agentName: string) => {
    setSelectedAgentName(agentName);
    setShowSkillPicker(false);
    setSkillPickerQuery('');
    setConfirmResetAll(false);
    setConfirmDisableAgentName('');
  };

  const handleAgentProviderChange = (agent: NormalizedAgentConfig, nextProviderId: string) => {
    const targetProviderId = nextProviderId || defaultLlmProviderId;
    const targetProvider = hubProviders.find((p) => p.id === targetProviderId);
    const candidateModels = targetProvider?.models?.llm || [];
    const keepModel = !agent.model || candidateModels.includes(agent.model);
    updateAgentDraft(agent.name, (prev) => ({
      ...prev,
      provider_id: nextProviderId,
      model: keepModel ? prev.model : '',
    }));
    if (!keepModel && customModelAgent === agent.name) {
      setCustomModelAgent('');
      setCustomModelInput('');
    }
  };

  const handleSaveAgent = async (draft: NormalizedAgentConfig) => {
    // 串行保存锁：防止切换智能体后并发保存导致 onAgentsChange 相互覆盖
    if (savingAgentName) return;

    const parseDraftNum = (field: string, fallback: number, isInt: boolean): number => {
      const key = getNumDraftKey(draft.name, field);
      if (!(key in numericDrafts)) return fallback;
      const raw = numericDrafts[key].trim();
      if (!raw) return fallback;
      const parsed = isInt ? parseInt(raw, 10) : parseFloat(raw);
      return Number.isFinite(parsed) ? parsed : fallback;
    };

    const rawTemp = parseDraftNum('temperature', draft.temperature, false);
    const rawMaxTokens = parseDraftNum('max_tokens', draft.max_tokens, true);
    const topPKey = getNumDraftKey(draft.name, 'top_p');
    const rawTopP =
      topPKey in numericDrafts
        ? numericDrafts[topPKey].trim() === ''
          ? null
          : Number.isFinite(parseFloat(numericDrafts[topPKey]))
            ? parseFloat(numericDrafts[topPKey])
            : draft.top_p
        : draft.top_p;
    const rawContextWindow = parseDraftNum('context_window', draft.context_window, true);
    const rawMemoryWindow = parseDraftNum('memory_window', draft.memory_window, true);
    const rawMaxIterations = parseDraftNum('max_iterations', draft.max_iterations, true);

    const safeTemp = Math.round(clampNumber(rawTemp, 0, 2) * 100) / 100;
    const safeMaxTokens = Math.round(clampNumber(rawMaxTokens, 256, 200000));
    const safeTopP =
      rawTopP === null ? null : Math.round(clampNumber(rawTopP, 0.05, 1) * 100) / 100;
    const safeContextWindow =
      rawContextWindow <= 0 ? 0 : Math.round(clampNumber(rawContextWindow, 4096, 1000000));
    const safeMemoryWindow = Math.round(clampNumber(rawMemoryWindow, 0, 50));
    const safeMaxIterations = Math.round(clampNumber(rawMaxIterations, 1, 30));
    const safeSystemPrompt =
      draft.system_prompt.trim() === draft.default_system_prompt.trim() ? '' : draft.system_prompt;
    const cleanedSkills = dedupeStrings(draft.skills);

    setSavingAgentName(draft.name);
    setFeedback(null);
    setAgentSaveFeedback(null);
    try {
      await llmApi.updateAgentModel(draft.name, {
        name: draft.name,
        display_name: draft.display_name,
        description: draft.description,
        provider_id: draft.provider_id || '',
        model: draft.model.trim(),
        temperature: safeTemp,
        top_p: safeTopP,
        max_tokens: safeMaxTokens,
        context_window: safeContextWindow,
        memory_window: safeMemoryWindow,
        max_iterations: safeMaxIterations,
        enable_project_context: draft.enable_project_context,
        custom_instructions: draft.custom_instructions.slice(0, 4000),
        system_prompt: safeSystemPrompt,
        skills: cleanedSkills,
        enabled: draft.enabled,
      });

      const listRes = await llmApi.listAgentModels();
      if (!mountedRef.current) return;
      const freshAgents = (listRes.data?.agents || []).map((a) => ({
        ...a,
        provider_id: a.provider_id || '',
      }));
      onAgentsChange(freshAgents);
      setDirtyDrafts((prev) => {
        if (!(draft.name in prev)) return prev;
        const copy = { ...prev };
        delete copy[draft.name];
        return copy;
      });
      clearAgentNumericDrafts(draft.name);
      setConfirmDisableAgentName('');
      setCustomMaxTokensMode((prev) => ({ ...prev, [draft.name]: false }));
      setCustomTopPMode((prev) => ({ ...prev, [draft.name]: false }));
      setCustomContextMode((prev) => ({ ...prev, [draft.name]: false }));
      setAgentSaveFeedback({ agentName: draft.name, type: 'success', text: '已保存并生效' });
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setAgentSaveFeedback({
        agentName: draft.name,
        type: 'error',
        text: getApiErrorMessage(e, `保存「${draft.display_name}」配置失败`),
      });
    } finally {
      if (mountedRef.current) {
        setSavingAgentName('');
      }
    }
  };

  const handleResetAllAgents = async () => {
    setResettingAll(true);
    setFeedback(null);
    try {
      await llmApi.resetAgentModels();
      const res = await llmApi.listAgentModels();
      if (!mountedRef.current) return;
      const freshAgents = (res.data?.agents || []).map((a) => ({
        ...a,
        provider_id: a.provider_id || '',
      }));
      onAgentsChange(freshAgents);
      setDirtyDrafts({});
      setNumericDrafts({});
      setConfirmDisableAgentName('');
      setCustomMaxTokensMode({});
      setCustomTopPMode({});
      setCustomContextMode({});
      setCustomModelAgent('');
      setCustomModelInput('');
      setConfirmResetAll(false);
      setFeedback({ type: 'success', text: '已将全部智能体的模型、上下文参数、提示词与技能恢复为默认值' });
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '恢复默认失败') });
    } finally {
      if (mountedRef.current) {
        setResettingAll(false);
      }
    }
  };

  const handleRefresh = async () => {
    if (!onRefreshAll) return;
    setRefreshing(true);
    setFeedback(null);
    try {
      await onRefreshAll();
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  const handleViewSkillDetail = async (skill: SkillSummary) => {
    const skillName = String(skill.name || '').trim();
    if (!skillName) return;
    const seq = ++skillDetailReqSeqRef.current;
    setViewingSkillSummary(skill);
    setViewingSkillDetail(null);
    setViewingSkillError(null);
    setViewingSkillLoading(true);
    try {
      const res = await skillApi.get(skillName);
      if (!mountedRef.current || skillDetailReqSeqRef.current !== seq) return;
      setViewingSkillDetail(res.data);
    } catch (e: unknown) {
      if (!mountedRef.current || skillDetailReqSeqRef.current !== seq) return;
      setViewingSkillError(getApiErrorMessage(e, '加载技能详情失败'));
    } finally {
      if (mountedRef.current && skillDetailReqSeqRef.current === seq) {
        setViewingSkillLoading(false);
      }
    }
  };

  const closeSkillDetailModal = () => {
    skillDetailReqSeqRef.current += 1;
    setViewingSkillSummary(null);
    setViewingSkillDetail(null);
    setViewingSkillError(null);
    setViewingSkillLoading(false);
  };

  const defaultLlmProvider = hubProviders.find((p) => p.id === defaultLlmProviderId) || null;
  const llmProviders = hubProviders.filter((p) => p.enabled && p.capabilities.includes('llm'));

  const selectedAgent = selectedAgentName ? getEffectiveAgent(selectedAgentName) : null;
  const selectedAgentSaved = selectedAgentName ? savedAgentMap.get(selectedAgentName) || null : null;
  const selectedAgentDirty = selectedAgent ? isAgentDirty(selectedAgent.name) : false;

  // 列表为空时区分加载中、加载失败与真正为空
  const renderListPlaceholder = (emptyText: string) => {
    if (loading) {
      return (
        <Empty className="gap-2 py-10 text-sm text-muted-foreground">
          <Spinner className="size-5 text-primary" aria-hidden="true" />
          <span>正在加载...</span>
        </Empty>
      );
    }
    if (loadError) {
      return (
        <Empty className="gap-2.5 py-10 text-sm">
          <span className="text-destructive">{loadError}</span>
          {onRefreshAll && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
            >
              <RefreshCw />
              <span>{refreshing ? '重试中...' : '重试'}</span>
            </Button>
          )}
        </Empty>
      );
    }
    return (
      <Empty className="py-10 text-sm text-muted-foreground">
        {emptyText}
      </Empty>
    );
  };

  const renderAgentConfigView = () => {
    if (agents.length === 0) {
      return (
        <Card asChild className="px-4 md:px-5">
          <section>{renderListPlaceholder('暂无可配置的智能体')}</section>
        </Card>
      );
    }

    const renderSelectedDetail = (agent: NormalizedAgentConfig) => {
      const selectedProviderId = agent.provider_id || '';
      const effectiveProvider = selectedProviderId
        ? hubProviders.find((p) => p.id === selectedProviderId) || null
        : defaultLlmProvider;
      const providerModels = effectiveProvider?.models?.llm || [];
      const agentModelInList = !agent.model || providerModels.includes(agent.model);
      const providerOptions =
        selectedProviderId && !llmProviders.some((p) => p.id === selectedProviderId)
          ? [...llmProviders, ...(effectiveProvider ? [effectiveProvider] : [])]
          : llmProviders;

      const isMaxTokensCustom =
        Boolean(customMaxTokensMode[agent.name]) ||
        !(MAX_TOKENS_PRESETS as readonly number[]).includes(agent.max_tokens);
      const isTopPCustom =
        Boolean(customTopPMode[agent.name]) ||
        (agent.top_p !== null && !(TOP_P_PRESETS as readonly number[]).includes(agent.top_p));
      const isContextCustom =
        Boolean(customContextMode[agent.name]) || !CONTEXT_WINDOW_PRESET_VALUES.has(agent.context_window);

      const isPromptCustomized =
        Boolean(agent.default_system_prompt) &&
        agent.system_prompt.trim() !== agent.default_system_prompt.trim();
      const isPromptOpen = Boolean(promptExpanded[agent.name]);

      // 区块三：并集 default_skills ∪ saved.skills ∪ draft.skills，保持默认归属在前、额外挂载在后
      const defaultSkillSet = new Set(agent.default_skills);
      const savedExtraSkills = (selectedAgentSaved?.skills || []).filter((s) => !defaultSkillSet.has(s));
      const draftExtraSkills = agent.skills.filter((s) => !defaultSkillSet.has(s));
      const unionSkillNames = dedupeStrings([...agent.default_skills, ...savedExtraSkills, ...draftExtraSkills]);
      const enabledSkillSet = new Set(agent.skills);
      const enabledCount = unionSkillNames.filter((s) => enabledSkillSet.has(s)).length;
      const skillsDiffFromDefault =
        !areStringListsEqual(agent.skills, agent.default_skills) || agent.skills_customized;

      // 可额外挂载的技能列表（从全量 Skill 库中排除已启用的）
      const pickerKeyword = skillPickerQuery.trim().toLowerCase();
      const candidateExtraSkills = skills.filter((s) => {
        if (enabledSkillSet.has(s.name)) return false;
        if (!pickerKeyword) return true;
        const name = (s.name || '').toLowerCase();
        const cnName = getSkillCnName(s.name || '').toLowerCase();
        const desc = (s.description || '').toLowerCase();
        const cat = (s.category || '').toLowerCase();
        const triggers = Array.isArray(s.triggers) ? s.triggers.join(' ').toLowerCase() : '';
        return (
          name.includes(pickerKeyword) ||
          cnName.includes(pickerKeyword) ||
          desc.includes(pickerKeyword) ||
          cat.includes(pickerKeyword) ||
          triggers.includes(pickerKeyword)
        );
      });

      const handleToggleSkill = (skillName: string, checked: boolean) => {
        updateAgentDraft(agent.name, (prev) => {
          const nextSkills = checked
            ? dedupeStrings([...prev.skills, skillName])
            : prev.skills.filter((item) => item !== skillName);
          return {
            ...prev,
            skills: nextSkills,
            skills_customized: !areStringListsEqual(nextSkills, prev.default_skills),
          };
        });
      };

      const handleBindExtraSkill = (skillName: string) => {
        handleToggleSkill(skillName, true);
      };

      const handleRestoreDefaultSkills = () => {
        updateAgentDraft(agent.name, (prev) => ({
          ...prev,
          skills: [...prev.default_skills],
          skills_customized: false,
        }));
      };

      const defaultIter = DEFAULT_MAX_ITERATIONS_BY_AGENT[agent.name] ?? 10;
      const recHint = AGENT_RECOMMENDATION_HINTS[agent.name];
      const isAdvancedOpen = Boolean(advancedExpanded[agent.name]);
      const isAnySaving = Boolean(savingAgentName);

      const getNumInputValue = (field: string, fallback: number | null): string => {
        const key = getNumDraftKey(agent.name, field);
        if (key in numericDrafts) return numericDrafts[key];
        return fallback === null ? '' : String(fallback);
      };

      const setNumInputDraft = (field: string, val: string) => {
        const key = getNumDraftKey(agent.name, field);
        setNumericDrafts((prev) => ({ ...prev, [key]: val }));
      };

      const clearNumInputDraft = (field: string) => {
        const key = getNumDraftKey(agent.name, field);
        setNumericDrafts((prev) => {
          if (!(key in prev)) return prev;
          const copy = { ...prev };
          delete copy[key];
          return copy;
        });
      };

      const handleAppendInstructionExample = (exampleText: string) => {
        updateAgentDraft(agent.name, (prev) => {
          const cur = prev.custom_instructions.trim();
          if (cur.includes(exampleText)) return prev;
          const combined = cur ? `${cur}\n${exampleText}` : exampleText;
          return { ...prev, custom_instructions: combined.slice(0, 4000) };
        });
      };

      return (
        <div className="flex flex-col gap-5" key={agent.name}>
          {/* 顶部智能体标题与保存栏 */}
          <div
            className="flex flex-wrap justify-between items-start gap-3 border-b border-b-border pb-3.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div
                className={cn(
                  'flex size-9 shrink-0 items-center justify-center rounded-md border',
                  agent.enabled ? 'border-primary-border bg-primary-soft' : 'border-border bg-muted',
                )}
              >
                <Bot className={cn('size-5', agent.enabled ? 'text-primary' : 'text-muted-foreground/70')} />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="m-0 text-lg font-bold text-foreground">
                    {agent.display_name}
                  </h3>
                  {!agent.enabled && <Badge variant="danger">已停用</Badge>}
                  {selectedAgentDirty && <Badge variant="warning">未保存修改</Badge>}
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {agent.description}
                </p>
              </div>
            </div>

          </div>

          {!agent.enabled && (
            <Alert variant="warning">
              <AlertTriangle />
              <AlertDescription>该智能体已停用，业务流程调用时会被拦截。点击「恢复启用」后保存即可恢复。</AlertDescription>
              <AlertAction>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => updateAgentDraft(agent.name, (prev) => ({ ...prev, enabled: true }))}
                >
                  恢复启用
                </Button>
              </AlertAction>
            </Alert>
          )}

          {/* 主配置 1：该智能体使用的模型 */}
          <div
            className="flex flex-col gap-3.5 rounded-lg border bg-muted/50 p-4"
          >
            <div
              className="flex flex-wrap items-center justify-between gap-2.5"
            >
              <h4 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                <Cpu className="size-4 text-primary" />
                <span>一、使用模型</span>
              </h4>
              {recHint && (
                <span className="text-xs text-muted-foreground">
                  {recHint}
                </span>
              )}
            </div>

            {hubProviders.length === 0 && (
              <Alert variant="info" size="sm">
                <AlertCircle />
                <AlertDescription>
                  {onNavigateToLlm
                    ? '尚未在「模型配置」中配置可用模型平台，将跟随全局对话模型运行。'
                    : '当前账号无模型配置权限，或管理员尚未配置可用模型，将跟随全局对话模型运行。'}
                </AlertDescription>
              </Alert>
            )}

            <div
              className="grid grid-cols-1 gap-3.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,250px),1fr))]"
            >
              <div>
                <label className="mb-1.5 block text-sm font-medium text-body" htmlFor={`agent-provider-${agent.name}`}>
                  模型平台
                </label>
                <Select
                  value={toSelectValue(selectedProviderId)}
                  onValueChange={(next) => handleAgentProviderChange(agent, fromSelectValue(next))}
                >
                  <SelectTrigger id={`agent-provider-${agent.name}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={SELECT_EMPTY_VALUE}>
                      跟随全局默认对话平台（推荐）{defaultLlmProvider ? ` · ${defaultLlmProvider.name}` : ''}
                    </SelectItem>
                    {providerOptions.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}
                        {p.configured ? '' : '（未配置密钥）'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedProviderId && (
                  <div className="mt-1.5 text-xs text-muted-foreground">
                    单独使用「{effectiveProvider?.name || selectedProviderId}」平台
                  </div>
                )}
              </div>

              <div>
                <div
                  className="mb-1.5 flex justify-between items-center gap-2"
                >
                  <label
                    className="block text-sm font-medium text-body mb-0"
                    htmlFor={customModelAgent === agent.name ? `agent-custom-model-${agent.name}` : `agent-model-${agent.name}`}
                  >
                    具体模型
                  </label>
                  <Button
                    variant="link"
                    size="sm"
                    className="text-xs max-md:min-h-9 pointer-coarse:min-h-9"
                    type="button"
                    onClick={() => {
                      if (customModelAgent === agent.name) {
                        setCustomModelAgent('');
                      } else {
                        setCustomModelAgent(agent.name);
                        setCustomModelInput(agent.model || '');
                      }
                    }}
                  >
                    {customModelAgent === agent.name ? '返回下拉选择' : '手动填写模型名'}
                  </Button>
                </div>

                {customModelAgent === agent.name ? (
                  <div className="flex gap-2 max-md:flex-wrap">
                    <Input
                      id={`agent-custom-model-${agent.name}`}
                      type="text"
                      value={customModelInput}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCustomModelInput(val);
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, model: val.trim() }));
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') {
                          updateAgentDraft(agent.name, (prev) => ({ ...prev, model: customModelInput.trim() }));
                          setCustomModelAgent('');
                        }
                      }}
                      placeholder="输入完整模型名称（留空跟随全局默认）"
                      className="flex-1 bg-card"
                    />
                    <Button
                      variant="soft"
                      type="button"
                      onClick={() => {
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, model: customModelInput.trim() }));
                        setCustomModelAgent('');
                      }}
                    >
                      确认
                    </Button>
                  </div>
                ) : (
                  <Select
                    value={toSelectValue(agent.model)}
                    onValueChange={(next) =>
                      updateAgentDraft(agent.name, (prev) => ({ ...prev, model: fromSelectValue(next) }))
                    }
                  >
                    <SelectTrigger id={`agent-model-${agent.name}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>
                        {selectedProviderId
                          ? `使用该平台默认模型${providerModels[0] ? `（${providerModels[0]}）` : ''}`
                          : `跟随全局默认模型（推荐${defaultLlmModel ? `：${defaultLlmModel}` : ''}）`}
                      </SelectItem>
                      {!agentModelInList && agent.model && (
                        <SelectItem value={agent.model}>{agent.model}（当前自定义）</SelectItem>
                      )}
                      {providerModels.map((m) => (
                        <SelectItem key={m} value={m}>
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}

                <div
                  className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                >
                  {agent.model && (
                    <span>
                      当前生效：
                      <strong className="font-medium text-body">{agent.model}</strong>
                    </span>
                  )}
                  {agent.model && (
                    <Button
                      variant="link"
                      size="sm"
                      className="text-xs max-md:min-h-9 pointer-coarse:min-h-9"
                      type="button"
                      onClick={() => {
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, model: '' }));
                        if (customModelAgent === agent.name) setCustomModelInput('');
                      }}
                    >
                      恢复跟随默认
                    </Button>
                  )}
                  {providerModels.length === 0 && onNavigateToLlm && (
                    <Button
                      variant="link"
                      size="sm"
                      className="text-xs underline max-md:min-h-9 pointer-coarse:min-h-9"
                      type="button"
                      onClick={onNavigateToLlm}
                    >
                      前往「模型配置」拉取模型
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 主配置 2：企业专属写作要求与禁令（业务员最常用，提至核心主位） */}
          <div
            className="flex flex-col gap-2.5 rounded-lg border border-primary-border bg-primary-soft/50 p-4"
          >
            <div
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <h4 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                <Sparkles className="size-4 text-primary" />
                <span>二、企业专属写作要求与禁令</span>
              </h4>
              <div className="flex items-center gap-2">
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {agent.custom_instructions.length} / 4000
                </span>
                {agent.custom_instructions && (
                  <Button
                    variant="link"
                    size="sm"
                    className="text-2xs text-destructive hover:not-disabled:text-destructive-strong max-md:min-h-9 pointer-coarse:min-h-9"
                    type="button"
                    onClick={() =>
                      updateAgentDraft(agent.name, (prev) => ({ ...prev, custom_instructions: '' }))
                    }
                  >
                    清空
                  </Button>
                )}
              </div>
            </div>

            <Textarea
              rows={4}
              maxLength={4000}
              value={agent.custom_instructions}
              onChange={(e) =>
                updateAgentDraft(agent.name, (prev) => ({
                  ...prev,
                  custom_instructions: e.target.value,
                }))
              }
              placeholder="例如：我方为软件研发企业，严禁编造硬件生产资质；所有报价单位统一保留两位小数；技术方案突出本地 2 小时应急响应能力。"
              className="w-full bg-card leading-relaxed resize-y"
            />

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-2xs text-muted-foreground">常用示例（点击追加）：</span>
              {CUSTOM_INSTRUCTION_EXAMPLES.map((ex) => (
                <Tooltip key={ex.label} content={ex.text}>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => handleAppendInstructionExample(ex.text)}
                    className="h-6 bg-card px-2 py-0 text-2xs hover:not-disabled:bg-card"
                  >
                    <Plus />
                    <span>{ex.label}</span>
                  </Button>
                </Tooltip>
              ))}
            </div>
          </div>

          {/* 默认折叠：高级参数 */}
          <Collapsible
            className="overflow-hidden rounded-lg border bg-card"
            open={isAdvancedOpen}
            onOpenChange={() =>
              setAdvancedExpanded((prev) => ({ ...prev, [agent.name]: !prev[agent.name] }))
            }
          >
            <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="h-auto w-full justify-between gap-2.5 rounded-none border-0 border-b-border bg-muted/50 px-4 py-3 text-left font-normal whitespace-normal focus-visible:-outline-offset-2 data-[state=open]:border-b"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {isAdvancedOpen ? (
                  <ChevronDown className="size-4 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-4 text-muted-foreground" />
                )}
                <SlidersHorizontal className="size-3.5 text-muted-foreground" />
                <span className="text-sm font-semibold text-foreground">
                  高级参数
                </span>
                {isPromptCustomized && <Badge variant="primary">自定义提示词</Badge>}
                {skillsDiffFromDefault && <Badge variant="warning">自定义技能</Badge>}
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {isAdvancedOpen ? '收起' : '展开'}
              </span>
            </Button>
            </CollapsibleTrigger>

            <CollapsibleContent>
              <div className="flex flex-col gap-4 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    内部标识：
                    <code
                      className="rounded-xs bg-muted px-1.5 py-0.5 font-mono text-foreground"
                    >
                      {agent.name}
                    </code>
                  </span>
                </div>

                {/* 生成与上下文微调参数 */}
                <div
                  className="grid grid-cols-1 gap-3.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))]"
                >
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body" id={`agent-temperature-label-${agent.name}`}>
                      生成灵活度 (Temperature)
                    </label>
                    <div
                      className="flex min-h-9 items-center gap-2.5 rounded-md border border-input bg-card px-2.5 py-0.5"
                    >
                      <Slider
                        className="flex-1"
                        min={0}
                        max={2}
                        step={0.1}
                        aria-labelledby={`agent-temperature-label-${agent.name}`}
                        value={[Math.min(2, Math.max(0, agent.temperature))]}
                        onValueChange={([next]) => {
                          clearNumInputDraft('temperature');
                          updateAgentDraft(agent.name, (prev) => ({
                            ...prev,
                            temperature: next,
                          }));
                        }}
                      />
                      <Input
                        size="sm"
                        className="w-16 bg-muted/50 px-1.5 text-center tabular-nums"
                        type="number"
                        min={0}
                        max={2}
                        step={0.1}
                        aria-label="Temperature 数值"
                        value={getNumInputValue('temperature', agent.temperature)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setNumInputDraft('temperature', raw);
                          const parsed = parseFloat(raw);
                          if (raw.trim() !== '' && Number.isFinite(parsed)) {
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              temperature: clampNumber(parsed, 0, 2),
                            }));
                          }
                        }}
                        onBlur={() => {
                          const raw = getNumInputValue('temperature', agent.temperature).trim();
                          const parsed = parseFloat(raw);
                          clearNumInputDraft('temperature');
                          if (raw !== '' && Number.isFinite(parsed)) {
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              temperature: Math.round(clampNumber(parsed, 0, 2) * 100) / 100,
                            }));
                          }
                        }}
                      />
                    </div>
                    <div className="mt-1.5 text-2xs text-muted-foreground">
                      范围 0~2.0；低值严谨稳定，高值更具创意
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body" htmlFor={`agent-max-tokens-${agent.name}`}>
                      最大输出长度 (max_tokens)
                    </label>
                    <div className="flex gap-2 max-md:flex-wrap">
                      <Select
                        value={isMaxTokensCustom ? 'custom' : String(agent.max_tokens)}
                        onValueChange={(next) => {
                          clearNumInputDraft('max_tokens');
                          if (next === 'custom') {
                            setCustomMaxTokensMode((prev) => ({ ...prev, [agent.name]: true }));
                          } else {
                            setCustomMaxTokensMode((prev) => ({ ...prev, [agent.name]: false }));
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              max_tokens: parseInt(next, 10),
                            }));
                          }
                        }}
                      >
                        <SelectTrigger id={`agent-max-tokens-${agent.name}`} className="flex-1">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {MAX_TOKENS_PRESETS.map((v) => (
                            <SelectItem key={v} value={String(v)}>
                              {v.toLocaleString()} Tokens
                            </SelectItem>
                          ))}
                          <SelectItem value="custom">自定义...</SelectItem>
                        </SelectContent>
                      </Select>
                      {isMaxTokensCustom && (
                        <Input
                          type="number"
                          min={256}
                          max={200000}
                          step={512}
                          value={getNumInputValue('max_tokens', agent.max_tokens)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setNumInputDraft('max_tokens', raw);
                            const parsed = parseInt(raw, 10);
                            if (raw.trim() !== '' && Number.isFinite(parsed)) {
                              updateAgentDraft(agent.name, (prev) => ({
                                ...prev,
                                max_tokens: parsed,
                              }));
                            }
                          }}
                          onBlur={() => {
                            const raw = getNumInputValue('max_tokens', agent.max_tokens).trim();
                            const parsed = parseInt(raw, 10);
                            clearNumInputDraft('max_tokens');
                            if (raw !== '' && Number.isFinite(parsed)) {
                              updateAgentDraft(agent.name, (prev) => ({
                                ...prev,
                                max_tokens: Math.round(clampNumber(parsed, 256, 200000)),
                              }));
                            }
                          }}
                          className="w-27 bg-card"
                        />
                      )}
                    </div>
                    <div className="mt-1.5 text-2xs text-muted-foreground">
                      单次回复最大输出 Token（256 ~ 200,000）
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body" htmlFor={`agent-top-p-${agent.name}`}>
                      核采样 (Top-P，可选)
                    </label>
                    <div className="flex gap-2 max-md:flex-wrap">
                      <Select
                        value={toSelectValue(isTopPCustom ? 'custom' : agent.top_p === null ? '' : String(agent.top_p))}
                        onValueChange={(next) => {
                          const val = fromSelectValue(next);
                          clearNumInputDraft('top_p');
                          if (val === 'custom') {
                            setCustomTopPMode((prev) => ({ ...prev, [agent.name]: true }));
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              top_p: prev.top_p ?? 0.9,
                            }));
                          } else if (val === '') {
                            setCustomTopPMode((prev) => ({ ...prev, [agent.name]: false }));
                            updateAgentDraft(agent.name, (prev) => ({ ...prev, top_p: null }));
                          } else {
                            setCustomTopPMode((prev) => ({ ...prev, [agent.name]: false }));
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              top_p: parseFloat(val),
                            }));
                          }
                        }}
                      >
                        <SelectTrigger id={`agent-top-p-${agent.name}`} className="flex-1">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={SELECT_EMPTY_VALUE}>跟随模型默认</SelectItem>
                          {TOP_P_PRESETS.map((v) => (
                            <SelectItem key={v} value={String(v)}>
                              {v}
                            </SelectItem>
                          ))}
                          <SelectItem value="custom">自定义...</SelectItem>
                        </SelectContent>
                      </Select>
                      {isTopPCustom && (
                        <Input
                          type="number"
                          min={0.05}
                          max={1}
                          step={0.05}
                          placeholder="0.9"
                          value={getNumInputValue('top_p', agent.top_p)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setNumInputDraft('top_p', raw);
                            if (raw.trim() === '') return;
                            const parsed = parseFloat(raw);
                            if (Number.isFinite(parsed)) {
                              updateAgentDraft(agent.name, (prev) => ({
                                ...prev,
                                top_p: clampNumber(parsed, 0.05, 1),
                              }));
                            }
                          }}
                          onBlur={() => {
                            const raw = getNumInputValue('top_p', agent.top_p).trim();
                            clearNumInputDraft('top_p');
                            if (raw === '') {
                              setCustomTopPMode((prev) => ({ ...prev, [agent.name]: false }));
                              updateAgentDraft(agent.name, (prev) => ({ ...prev, top_p: null }));
                              return;
                            }
                            const parsed = parseFloat(raw);
                            if (Number.isFinite(parsed)) {
                              updateAgentDraft(agent.name, (prev) => ({
                                ...prev,
                                top_p: Math.round(clampNumber(parsed, 0.05, 1) * 100) / 100,
                              }));
                            }
                          }}
                          className="w-21 bg-card"
                        />
                      )}
                    </div>
                    <div className="mt-1.5 text-2xs text-muted-foreground">
                      控制候选词概率采样范围（0.05 ~ 1.0），留空跟随默认
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body" htmlFor={`agent-context-window-${agent.name}`}>
                      最大输入上下文窗口 (context_window)
                    </label>
                    <div className="flex gap-2 max-md:flex-wrap">
                      <Select
                        value={isContextCustom ? 'custom' : String(agent.context_window)}
                        onValueChange={(val) => {
                          clearNumInputDraft('context_window');
                          if (val === 'custom') {
                            setCustomContextMode((prev) => ({ ...prev, [agent.name]: true }));
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              context_window: prev.context_window >= 4096 ? prev.context_window : 32768,
                            }));
                          } else {
                            setCustomContextMode((prev) => ({ ...prev, [agent.name]: false }));
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              context_window: parseInt(val, 10),
                            }));
                          }
                        }}
                      >
                        <SelectTrigger id={`agent-context-window-${agent.name}`} className="flex-1">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {CONTEXT_WINDOW_PRESETS.map((opt) => (
                            <SelectItem key={opt.value} value={String(opt.value)}>
                              {opt.label}
                            </SelectItem>
                          ))}
                          <SelectItem value="custom">自定义 Tokens...</SelectItem>
                        </SelectContent>
                      </Select>
                      {isContextCustom && (
                        <Input
                          type="number"
                          min={4096}
                          max={1000000}
                          step={1024}
                          placeholder="32768"
                          value={getNumInputValue('context_window', agent.context_window)}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setNumInputDraft('context_window', raw);
                            if (raw.trim() === '') return;
                            const parsed = parseInt(raw, 10);
                            if (Number.isFinite(parsed) && parsed > 0) {
                              updateAgentDraft(agent.name, (prev) => ({
                                ...prev,
                                context_window: parsed,
                              }));
                            }
                          }}
                          onBlur={() => {
                            const raw = getNumInputValue('context_window', agent.context_window).trim();
                            clearNumInputDraft('context_window');
                            if (raw === '' || parseInt(raw, 10) <= 0) {
                              setCustomContextMode((prev) => ({ ...prev, [agent.name]: false }));
                              updateAgentDraft(agent.name, (prev) => ({ ...prev, context_window: 0 }));
                              return;
                            }
                            const parsed = parseInt(raw, 10);
                            if (Number.isFinite(parsed)) {
                              updateAgentDraft(agent.name, (prev) => ({
                                ...prev,
                                context_window: Math.round(clampNumber(parsed, 4096, 1000000)),
                              }));
                            }
                          }}
                          className="w-29 bg-card"
                        />
                      )}
                    </div>
                    <div className="mt-1.5 text-2xs leading-normal text-muted-foreground">
                      超限时自动头尾精简中间长文本，防止小窗口模型超长报错（0 = 不额外裁剪）
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body" id={`agent-memory-window-label-${agent.name}`}>
                      多轮对话记忆轮数 (memory_window)
                    </label>
                    <div
                      className="flex min-h-9 items-center gap-2.5 rounded-md border border-input bg-card px-2.5 py-0.5"
                    >
                      <Slider
                        className="flex-1"
                        min={0}
                        max={50}
                        step={1}
                        aria-labelledby={`agent-memory-window-label-${agent.name}`}
                        value={[agent.memory_window]}
                        onValueChange={([next]) => {
                          clearNumInputDraft('memory_window');
                          updateAgentDraft(agent.name, (prev) => ({
                            ...prev,
                            memory_window: next,
                          }));
                        }}
                      />
                      <Input
                        size="sm"
                        className="w-16 bg-muted/50 px-1.5 text-center tabular-nums"
                        type="number"
                        min={0}
                        max={50}
                        step={1}
                        aria-label="记忆轮数"
                        value={getNumInputValue('memory_window', agent.memory_window)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setNumInputDraft('memory_window', raw);
                          const parsed = parseInt(raw, 10);
                          if (raw.trim() !== '' && Number.isFinite(parsed)) {
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              memory_window: clampNumber(parsed, 0, 50),
                            }));
                          }
                        }}
                        onBlur={() => {
                          const raw = getNumInputValue('memory_window', agent.memory_window).trim();
                          clearNumInputDraft('memory_window');
                          const parsed = parseInt(raw, 10);
                          updateAgentDraft(agent.name, (prev) => ({
                            ...prev,
                            memory_window: raw === '' || !Number.isFinite(parsed) ? 0 : Math.round(clampNumber(parsed, 0, 50)),
                          }));
                        }}
                      />
                      <span className="shrink-0 text-xs text-muted-foreground">轮</span>
                    </div>
                    <div className="mt-1.5 text-2xs leading-normal text-muted-foreground">
                      0 ~ 50 轮（默认 10 轮）；设为 0 表示单轮无记忆
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body">最大推理与调用步数 (max_iterations)</label>
                    <div className="flex items-center gap-2">
                      <Input
                        type="number"
                        min={1}
                        max={30}
                        step={1}
                        value={getNumInputValue('max_iterations', agent.max_iterations)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setNumInputDraft('max_iterations', raw);
                          const parsed = parseInt(raw, 10);
                          if (raw.trim() !== '' && Number.isFinite(parsed)) {
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              max_iterations: clampNumber(parsed, 1, 30),
                            }));
                          }
                        }}
                        onBlur={() => {
                          const raw = getNumInputValue('max_iterations', agent.max_iterations).trim();
                          clearNumInputDraft('max_iterations');
                          const parsed = parseInt(raw, 10);
                          updateAgentDraft(agent.name, (prev) => ({
                            ...prev,
                            max_iterations: raw === '' || !Number.isFinite(parsed) ? defaultIter : Math.round(clampNumber(parsed, 1, 30)),
                          }));
                        }}
                        className="w-27.5 bg-card"
                      />
                      <Badge variant="neutral" className="tabular-nums">
                        默认 {defaultIter} 步
                      </Badge>
                    </div>
                    <div className="mt-1.5 text-2xs leading-normal text-muted-foreground">
                      控制智能体自主分析与调用工具的最大步数（1 ~ 30 步）
                    </div>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-body">自动带入项目背景信息</label>
                    <label
                      htmlFor={`agent-project-context-${agent.name}`}
                      className={cn(
                        'flex min-h-9 cursor-pointer items-center justify-between gap-2.5 rounded-md border px-3 py-1.5',
                        agent.enable_project_context ? 'border-primary-border bg-primary-soft/50' : 'border-input bg-card',
                      )}
                    >
                      <span className="text-sm font-medium text-body">
                        {agent.enable_project_context ? '已开启自动带入项目摘要' : '已关闭项目摘要自动带入'}
                      </span>
                      <Switch
                        id={`agent-project-context-${agent.name}`}
                        checked={agent.enable_project_context}
                        onCheckedChange={(checked) =>
                          updateAgentDraft(agent.name, (prev) => ({
                            ...prev,
                            enable_project_context: checked,
                          }))
                        }
                      />
                    </label>
                    <div className="mt-1.5 text-2xs leading-normal text-muted-foreground">
                      开启后执行任务时自动带入当前项目的招标解读摘要与目录结构
                    </div>
                  </div>
                </div>

                {/* 系统角色提示词 (可展开编辑 + 一键恢复默认) */}
                <Collapsible
                  className="overflow-hidden rounded-md border bg-card"
                  open={isPromptOpen}
                  onOpenChange={() =>
                    setPromptExpanded((prev) => ({ ...prev, [agent.name]: !prev[agent.name] }))
                  }
                >
                  <div
                    className={cn('flex flex-wrap items-center justify-between gap-2.5 px-3 py-2.5', isPromptOpen ? 'border-b border-b-border bg-muted/50' : 'border-b-0 bg-card')}
                  >
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        className="h-auto gap-2 rounded-xs p-0 text-left text-sm font-semibold whitespace-normal text-foreground hover:not-disabled:bg-transparent hover:not-disabled:text-foreground max-md:min-h-9 pointer-coarse:min-h-9"
                      >
                        {isPromptOpen ? (
                          <ChevronDown className="size-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="size-3.5 text-muted-foreground" />
                        )}
                        <FileText className="size-3.5 text-primary" />
                        <span>底层系统提示词 (system_prompt)</span>
                        {isPromptCustomized && <Badge variant="primary">已自定义</Badge>}
                      </Button>
                    </CollapsibleTrigger>

                    <div className="flex items-center gap-2">
                      {isPromptCustomized && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() =>
                            updateAgentDraft(agent.name, (prev) => ({
                              ...prev,
                              system_prompt: prev.default_system_prompt,
                            }))
                          }
                          className="h-6 px-2 py-0 text-primary hover:not-disabled:text-primary"
                        >
                          <RotateCcw />
                          <span>恢复默认提示词</span>
                        </Button>
                      )}
                      <CollapsibleTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          className="h-6 px-2 py-0 text-xs"
                        >
                          {isPromptOpen ? '收起' : '展开查看 / 编辑'}
                        </Button>
                      </CollapsibleTrigger>
                    </div>
                  </div>

                  <CollapsibleContent>
                    <div className="flex flex-col gap-2 p-3">
                      <Textarea
                        rows={7}
                        value={agent.system_prompt}
                        onChange={(e) =>
                          updateAgentDraft(agent.name, (prev) => ({
                            ...prev,
                            system_prompt: e.target.value,
                          }))
                        }
                        placeholder="输入该智能体的系统角色 Prompt（清空并保存将恢复内置默认提示词）"
                        className="w-full font-sans leading-relaxed resize-y md:text-xs"
                      />
                      <div className="text-2xs text-muted-foreground">
                        定义底层系统角色指令；普通业务要求建议优先填写在上方的「企业专属写作要求与禁令」中。
                      </div>
                    </div>
                  </CollapsibleContent>
                </Collapsible>

                {/* 技能模块绑定（Skill） */}
                <div
                  className="flex flex-col gap-3 rounded-md border bg-muted/50 p-3.5"
                >
                  <SectionHeader
                    as="h4"
                    icon={<Layers />}
                    title="已绑定的技能"
                    meta={
                      <Badge variant="primary" className="tabular-nums">
                        已启用 {enabledCount} / {unionSkillNames.length}
                      </Badge>
                    }
                    actions={
                      <>
                        {skillsDiffFromDefault && (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={handleRestoreDefaultSkills}
                          >
                            <RotateCcw />
                            <span>恢复默认技能</span>
                          </Button>
                        )}
                        <Button
                          variant={showSkillPicker ? 'secondary' : 'soft'}
                          size="sm"
                          type="button"
                          onClick={() => {
                            setShowSkillPicker((prev) => !prev);
                            setSkillPickerQuery('');
                          }}
                          aria-expanded={showSkillPicker}
                        >
                          <Plus />
                          <span>{showSkillPicker ? '收起技能库' : '挂载其他技能'}</span>
                        </Button>
                      </>
                    }
                  />

                  {showSkillPicker && (
                    <div
                      className="flex flex-col gap-2.5 rounded-md border border-primary-border bg-card p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <InputGroup
                          size="sm"
                          className="max-w-full flex-[1_1_100%] md:max-w-95 md:flex-[1_1_240px]"
                        >
                          <InputGroupAddon>
                            <Search />
                          </InputGroupAddon>
                          <InputGroupInput
                            type="text"
                            value={skillPickerQuery}
                            onChange={(e) => setSkillPickerQuery(e.target.value)}
                            placeholder="搜索技能中文名、功能说明或标识..."
                          />
                          {skillPickerQuery && (
                            <InputGroupAddon align="inline-end">
                              <InputGroupButton
                                size="icon-xs"
                                type="button"
                                onClick={() => setSkillPickerQuery('')}
                                aria-label="清空技能搜索"
                              >
                                <X />
                              </InputGroupButton>
                            </InputGroupAddon>
                          )}
                        </InputGroup>
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-muted-foreground">
                            可挂载 {candidateExtraSkills.length} 项
                          </span>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            onClick={() => setShowSkillPicker(false)}
                            aria-label="关闭技能选择器"
                          >
                            <X />
                          </Button>
                        </div>
                      </div>

                      {candidateExtraSkills.length === 0 ? (
                        <div className="p-4 text-center text-xs text-muted-foreground">
                          {skillPickerQuery.trim()
                            ? `未找到匹配「${skillPickerQuery}」的可挂载技能`
                            : '平台全部技能均已挂载到当前智能体'}
                        </div>
                      ) : (
                        <div
                          className="grid max-h-60 grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-2 overflow-y-auto pr-0.5"
                        >
                          {candidateExtraSkills.map((skill) => {
                            const ownerKey = resolveSkillAgentKey(skill);
                            const ownerLabel = ownerKey ? agentDisplayNameMap.get(ownerKey) || ownerKey : '公共平台技能';
                            const cnName = getSkillCnName(skill.name);
                            return (
                              <div
                                className="flex flex-col justify-between gap-1.5 rounded-md border bg-muted/50 px-3 py-2.5"
                                key={skill.name}
                              >
                                <div>
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span
                                      className="truncate text-xs font-semibold text-foreground"
                                      title={`${cnName} (${skill.name})`}
                                    >
                                      {cnName}
                                    </span>
                                    <Badge variant="neutral" className="h-4.5 shrink-0 text-2xs">
                                      {ownerLabel}
                                    </Badge>
                                  </div>
                                  <div
                                    className="mt-1 line-clamp-2 text-2xs leading-normal text-muted-foreground"
                                  >
                                    {skill.description || '暂无说明'}
                                  </div>
                                </div>
                                <div className="flex justify-end gap-1.5">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    onClick={() => void handleViewSkillDetail(skill)}
                                    className="h-6 px-2 py-0 text-2xs"
                                  >
                                    <Eye />
                                    <span>详情</span>
                                  </Button>
                                  <Button
                                    variant="soft"
                                    size="sm"
                                    type="button"
                                    onClick={() => handleBindExtraSkill(skill.name)}
                                    className="h-6 px-2 py-0 text-2xs"
                                  >
                                    <Plus />
                                    <span>挂载</span>
                                  </Button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {unionSkillNames.length === 0 ? (
                    <Empty className="rounded-md border border-dashed border-input bg-card px-4 py-5">
                      <EmptyDescription className="text-xs">
                        该智能体暂未关联技能，可点击「挂载其他技能」按需添加。
                      </EmptyDescription>
                    </Empty>
                  ) : (
                    <div
                      className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,250px),1fr))] gap-2.5"
                    >
                      {unionSkillNames.map((skillName) => {
                        const meta: SkillSummary = skillByName.get(skillName) || {
                          name: skillName,
                          description: '已绑定技能模块',
                          category: agent.name,
                        };
                        const cnName = getSkillCnName(skillName);
                        const isChecked = enabledSkillSet.has(skillName);
                        const isDefault = defaultSkillSet.has(skillName);

                        return (
                          <div
                            className={cn(
                              'flex flex-col justify-between gap-2 rounded-md border px-3.5 py-3 transition-[border-color,opacity]',
                              isChecked ? 'border-primary-border bg-card opacity-100' : 'border-border bg-muted opacity-72',
                            )}
                            key={skillName}
                          >
                            <div className="flex items-start gap-2.5">
                              <Checkbox
                                className="mt-0.5"
                                checked={isChecked}
                                aria-label={`启用技能 ${cnName}`}
                                onCheckedChange={(checked) => handleToggleSkill(skillName, checked === true)}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className="text-sm font-semibold break-words text-foreground"
                                  >
                                    {cnName}
                                  </span>
                                  <Badge
                                    variant={isDefault ? 'neutral' : 'primary'}
                                    className="h-4.5 text-2xs"
                                  >
                                    {isDefault ? '默认归属' : '额外挂载'}
                                  </Badge>
                                  {typeof meta.requires_llm === 'boolean' && (
                                    <Badge
                                      variant={meta.requires_llm ? 'warning' : 'success'}
                                      className="h-4.5 text-2xs"
                                    >
                                      {meta.requires_llm ? 'AI 模型' : '本地规则'}
                                    </Badge>
                                  )}
                                </div>
                                {cnName !== skillName && (
                                  <div
                                    className="mt-0.5 font-mono text-2xs text-muted-foreground"
                                  >
                                    {skillName}
                                  </div>
                                )}
                                <div
                                  className="mt-1 text-xs leading-normal text-muted-foreground"
                                >
                                  {meta.description || '暂无说明'}
                                </div>
                              </div>
                            </div>

                            <div
                              className="flex items-center justify-end gap-2 border-t border-t-muted pt-1.5"
                            >
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                onClick={() => void handleViewSkillDetail(meta)}
                                className="h-6 px-2 py-0 text-2xs"
                              >
                                <Eye />
                                <span>查看详情</span>
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* 停用开关（带二次确认，防止误停核心智能体导致业务报错）；已停用时由顶部警示条恢复启用 */}
                {agent.enabled && (
                <div
                  className={cn(
                    'flex flex-col gap-2.5 rounded-md border px-3.5 py-3',
                    agent.enabled ? 'border-border bg-muted/50' : 'border-warning-border bg-warning-soft',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-[1_1_240px]">
                      <div className="text-sm font-semibold text-foreground">
                        停用智能体
                      </div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        停用后标书流程中「{agent.display_name}」相关功能将被阻断，请谨慎操作。
                      </div>
                    </div>

                    {confirmDisableAgentName === agent.name ? (
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            variant="danger"
                            size="sm"
                            type="button"
                            onClick={() => {
                              updateAgentDraft(agent.name, (prev) => ({ ...prev, enabled: false }));
                              setConfirmDisableAgentName('');
                            }}
                          >
                            确认停用
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => setConfirmDisableAgentName('')}
                          >
                            取消
                          </Button>
                        </div>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setConfirmDisableAgentName(agent.name)}
                          className="border-destructive text-destructive hover:not-disabled:border-destructive hover:not-disabled:text-destructive"
                        >
                          停用此智能体
                        </Button>
                      )}
                  </div>
                  {confirmDisableAgentName === agent.name && (
                    <div className="text-xs leading-normal text-destructive">
                      确认要停用「{agent.display_name}」吗？停用并保存后，所有成员使用该功能时都会收到「智能体已停用」拦截提示。
                    </div>
                  )}
                </div>
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>

          {/* 底部保存条：固定在可视区底部，保存结果就近显示 */}
          <div
            className="sticky bottom-0 z-raised flex flex-wrap items-center justify-between gap-3 border-t border-t-border bg-card px-0 py-3"
          >
            <div
              className="flex min-w-0 flex-[1_1_240px] items-center gap-1.5 text-xs"
              role="status"
            >
              {agentSaveFeedback && agentSaveFeedback.agentName === agent.name && (
                <>
                  {agentSaveFeedback.type === 'success' ? (
                    <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                  ) : (
                    <XCircle className="size-3.5 shrink-0 text-destructive" />
                  )}
                  <span
                    className={cn(agentSaveFeedback.type === 'success' ? 'text-success-strong' : 'text-destructive')}
                  >
                    {agentSaveFeedback.text}
                  </span>
                </>
              )}
            </div>
            <div
              className="flex flex-wrap items-center gap-2 max-md:w-full"
            >
              {selectedAgentDirty && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => discardAgentDraft(agent.name)}
                  disabled={isAnySaving}
                >
                  放弃修改
                </Button>
              )}
              <Button
                variant="primary"
                type="button"
                onClick={() => void handleSaveAgent(agent)}
                disabled={isAnySaving}
                className="max-md:flex-1 max-md:justify-center"
              >
                {savingAgentName === agent.name ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Save />
                )}
                <span>{savingAgentName === agent.name ? '保存中...' : '保存配置'}</span>
              </Button>
            </div>
          </div>
        </div>
      );
    };

    return (
      <div
        className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-[280px_minmax(0,1fr)] md:gap-5"
      >
        {/* 左侧智能体列表（移动端为顶部紧凑横向选择器） */}
        <Card size="sm" className="min-w-0 px-3.5 data-[size=sm]:gap-2.5 md:px-4.5">
          <h4 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
            <span>智能体列表</span>
          </h4>
          <div
            className="flex flex-row gap-2 max-md:overflow-x-auto max-md:pb-1 md:flex-col"
          >
            {agents.map((rawAgent) => {
              const effective = getEffectiveAgent(rawAgent.name);
              if (!effective) return null;
              const isSelected = selectedAgentName === effective.name;
              const dirty = isAgentDirty(effective.name);
              const agentProvider = effective.provider_id
                ? hubProviders.find((p) => p.id === effective.provider_id)
                : null;
              const ctxBadge = formatContextWindowBadge(effective.context_window);

              return (
                <div
                  key={effective.name}
                  onClick={() => handleSelectAgent(effective.name)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSelectAgent(effective.name);
                    }
                  }}
                  className={cn(
                    'cursor-pointer rounded-md border px-2.5 py-2 transition-[border-color,background-color] outline-none md:px-3 md:py-2.5',
                    focusRing,
                    'max-md:max-w-57.5 max-md:min-w-49 max-md:shrink-0',
                    isSelected ? 'border-primary-border border-l-3 border-l-primary bg-primary-soft/50' : 'border-border bg-card',
                    !effective.enabled && 'opacity-62',
                  )}
                >
                  <div className="flex justify-between items-center gap-1.5">
                    <div
                      className={cn('flex min-w-0 items-center gap-1.5 text-sm font-semibold', isSelected ? 'text-primary-strong' : 'text-foreground')}
                    >
                      <Bot
                        className={cn('size-3.5 shrink-0', effective.enabled ? 'text-primary' : 'text-muted-foreground/70')}
                      />
                      <span className="truncate">
                        {effective.display_name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {dirty && (
                        <Badge variant="warning" className="h-4.5 text-2xs">
                          未保存
                        </Badge>
                      )}
                      {!effective.enabled && (
                        <Badge variant="neutral" className="h-4.5 text-2xs">
                          停用
                        </Badge>
                      )}
                    </div>
                  </div>

                  <div
                    className="mt-1 truncate pl-0 text-xs text-muted-foreground md:pl-5"
                  >
                    {agentProvider ? `${agentProvider.name} · ` : ''}
                    {effective.model || '跟随全局默认模型'}
                  </div>

                  {ctxBadge && (
                    <div
                      className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-0 md:pl-5"
                    >
                      <Badge
                        variant="neutral"
                        className="h-4.75 text-2xs tabular-nums"
                      >
                        {ctxBadge}
                      </Badge>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>

        {/* 右侧当前智能体详细配置卡片 */}
        <Card className="min-w-0 px-4 md:px-5">
          {selectedAgent ? renderSelectedDetail(selectedAgent) : null}
        </Card>
      </div>
    );
  };

  const renderAllSkillsView = () => {
    const keyword = libraryQuery.trim().toLowerCase();

    const publicSkillsCount = skills.filter((s) => resolveSkillAgentKey(s) === null).length;

    const filteredSkills = skills.filter((skill) => {
      const ownerKey = resolveSkillAgentKey(skill);
      if (libraryAgentFilter === '__public__') {
        if (ownerKey !== null) return false;
      } else if (libraryAgentFilter !== 'all') {
        const enabledOn = enabledAgentsBySkill.get(skill.name) || [];
        const isOwnedOrBound =
          ownerKey === libraryAgentFilter || enabledOn.some((a) => a.name === libraryAgentFilter);
        if (!isOwnedOrBound) return false;
      }

      if (!keyword) return true;
      const name = String(skill.name || '').toLowerCase();
      const cnName = getSkillCnName(skill.name || '').toLowerCase();
      const desc = String(skill.description || '').toLowerCase();
      const cat = String(skill.category || '').toLowerCase();
      const triggers = Array.isArray(skill.triggers)
        ? skill.triggers.map((t) => String(t).toLowerCase()).join(' ')
        : '';
      return (
        name.includes(keyword) ||
        cnName.includes(keyword) ||
        desc.includes(keyword) ||
        cat.includes(keyword) ||
        triggers.includes(keyword)
      );
    });

    return (
      <Card asChild className="gap-3.5 px-4 md:px-5">
      <section>
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              <Layers className="size-4 text-primary" />
              <span>平台技能库</span>
              <TabsCount>
                {filteredSkills.length === skills.length
                  ? skills.length
                  : `${filteredSkills.length} / ${skills.length}`}
              </TabsCount>
            </h3>
          </div>

          <div
            className="flex flex-wrap items-center gap-2 max-md:w-full"
          >
            <Select value={libraryAgentFilter} onValueChange={setLibraryAgentFilter}>
              <SelectTrigger
                aria-label="按所属智能体筛选技能"
                size="sm"
                className="w-full max-w-full md:w-auto md:min-w-43.75"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部智能体与公共技能 ({skills.length})</SelectItem>
                {agents.map((a) => (
                  <SelectItem key={a.name} value={a.name}>
                    {a.display_name}
                  </SelectItem>
                ))}
                <SelectItem value="__public__">公共平台技能 ({publicSkillsCount})</SelectItem>
              </SelectContent>
            </Select>

            <InputGroup size="sm" className="w-full max-w-full md:w-60">
              <InputGroupAddon>
                <Search />
              </InputGroupAddon>
              <InputGroupInput
                type="text"
                value={libraryQuery}
                onChange={(e) => setLibraryQuery(e.target.value)}
                placeholder="筛选技能中文名、分类或触发词..."
              />
              {libraryQuery && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    type="button"
                    onClick={() => setLibraryQuery('')}
                    aria-label="清空技能库搜索"
                  >
                    <X />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>
          </div>
        </div>

        {skills.length === 0 ? (
          renderListPlaceholder('暂无注册的技能')
        ) : filteredSkills.length === 0 ? (
          <Empty className="py-8 text-sm text-muted-foreground">
            未找到符合当前筛选条件的技能
          </Empty>
        ) : (
          <div
            className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] items-stretch gap-3"
          >
            {filteredSkills.map((skill, i) => {
              const name = skill.name || '-';
              const desc = skill.description || '暂无说明';
              const category = skill.category || '通用';
              const version = skill.version || '';
              const triggers = Array.isArray(skill.triggers)
                ? skill.triggers.map((t) => String(t)).filter(Boolean)
                : [];
              const ownerKey = resolveSkillAgentKey(skill);
              const enabledAgents = enabledAgentsBySkill.get(name) || [];

              return (
                <div
                  className="flex h-full flex-col justify-between gap-2.5 rounded-lg border bg-card px-4 py-3.5"
                  key={`${name}-${i}`}
                >
                  <div className="flex flex-col gap-2">
                    <div className="flex justify-between items-start gap-2">
                      <div className="min-w-0">
                        <div
                          className="text-base leading-snug font-semibold break-words text-foreground"
                        >
                          {getSkillCnName(name)}
                        </div>
                        {getSkillCnName(name) !== name && (
                          <div
                            className="mt-0.5 font-mono text-2xs text-muted-foreground"
                          >
                            {name}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                        <Badge variant="primary">{category}</Badge>
                        {typeof skill.requires_llm === 'boolean' && (
                          <Badge
                            variant={skill.requires_llm ? 'warning' : 'success'}
                          >
                            {skill.requires_llm ? 'AI 模型' : '本地规则'}
                          </Badge>
                        )}
                      </div>
                    </div>

                    <div className="text-xs leading-normal text-muted-foreground">
                      {desc}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">启用智能体：</span>
                      {enabledAgents.length > 0 ? (
                        enabledAgents.map((a) => (
                          <Tooltip key={a.name} content={`前往配置「${a.display_name}」`}>
                            <BadgeButton
                              variant="neutral"
                              size="sm"
                              onClick={() => {
                                setSelectedAgentName(a.name);
                                handleSwitchView('agents');
                              }}
                              className="border-input bg-muted/50 hover:not-disabled:bg-muted"
                            >
                              <Bot className="size-3" />
                              <span>{a.display_name}</span>
                            </BadgeButton>
                          </Tooltip>
                        ))
                      ) : ownerKey === null ? (
                        <Badge variant="neutral" size="sm">
                          公共平台技能
                        </Badge>
                      ) : (
                        <span className="text-2xs text-muted-foreground">
                          暂未被智能体启用
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    className="flex items-center justify-between gap-2 border-t border-t-muted pt-2"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {version && (
                        <Badge variant="neutral" className="font-mono text-2xs">
                          v{version}
                        </Badge>
                      )}
                      {triggers.length > 0 && (
                        <span className="text-2xs text-muted-foreground">
                          {triggers.length} 个触发词
                        </span>
                      )}
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handleViewSkillDetail(skill)}
                      className="shrink-0"
                    >
                      <Eye />
                      <span>查看详情</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      </Card>
    );
  };

  const renderSkillDetailModal = () => {
    if (!viewingSkillSummary) return null;
    const modalName = String(viewingSkillDetail?.name || viewingSkillSummary.name || '');
    const modalCategory = String(viewingSkillDetail?.category || viewingSkillSummary.category || '通用');
    const modalVersion = String(viewingSkillDetail?.version || viewingSkillSummary.version || '');
    const modalDesc = String(viewingSkillDetail?.description || viewingSkillSummary.description || '暂无说明');
    const modalTriggers: string[] = Array.isArray(viewingSkillDetail?.triggers)
      ? viewingSkillDetail.triggers
      : Array.isArray(viewingSkillSummary.triggers)
        ? viewingSkillSummary.triggers.map((t) => String(t))
        : [];
    const modalAgentKey = viewingSkillDetail?.agent_key ?? resolveSkillAgentKey(viewingSkillSummary) ?? '';
    const matchedAgent = modalAgentKey ? agents.find((a) => a.name === modalAgentKey) : null;
    const enabledOnAgents = enabledAgentsBySkill.get(modalName) || [];
    const effectiveRequiresLlm =
      viewingSkillDetail?.requires_llm ?? viewingSkillSummary.requires_llm;

    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) closeSkillDetailModal();
        }}
      >
        <DialogContent
          className="md:w-[min(660px,94vw)]"
          closeLabel="关闭技能详情"
        >
          <DialogHeader className="gap-2">
            <DialogTitle className="inline-flex min-w-0 items-center gap-2">
              <Layers className="size-4 shrink-0 text-primary" />
              <span className="break-words">{getSkillCnName(modalName)}</span>
            </DialogTitle>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {getSkillCnName(modalName) !== modalName && (
                <code
                  className="rounded-xs bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground"
                >
                  {modalName}
                </code>
              )}
              <Badge variant="primary">{modalCategory}</Badge>
              {modalVersion && (
                <Badge variant="neutral" className="font-mono">
                  v{modalVersion}
                </Badge>
              )}
              {typeof effectiveRequiresLlm === 'boolean' && (
                <Badge
                  variant={effectiveRequiresLlm ? 'warning' : 'success'}
                >
                  {effectiveRequiresLlm ? 'AI 模型处理' : '本地规则处理'}
                </Badge>
              )}
            </div>
          </DialogHeader>

          <DialogBody className="flex flex-col gap-3.5">
            <div
              className="rounded-md border bg-muted/50 px-3.5 py-3 text-sm leading-relaxed text-body"
            >
              {modalDesc}
            </div>

            {viewingSkillLoading && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner className="size-3.5" aria-hidden="true" />
                <span>正在加载技能详细配置与说明...</span>
              </div>
            )}

            {viewingSkillError && (
              <Alert variant="danger" size="sm">
                <AlertCircle />
                <AlertDescription>{viewingSkillError}</AlertDescription>
              </Alert>
            )}

            <div
              className="grid grid-cols-1 gap-2.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))]"
            >
              <div
                className="rounded-md border bg-card px-3 py-2.5"
              >
                <div className="mb-1 text-2xs text-muted-foreground">
                  默认归属智能体
                </div>
                <div className="text-sm font-medium text-foreground">
                  {matchedAgent
                    ? matchedAgent.display_name
                    : effectiveRequiresLlm === false
                      ? '公共平台技能（纯本地规则）'
                      : '公共平台技能 / 默认全局对话模型'}
                </div>
              </div>

              <div
                className="rounded-md border bg-card px-3 py-2.5"
              >
                <div className="mb-1 text-2xs text-muted-foreground">
                  当前已启用的智能体
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {enabledOnAgents.length > 0 ? (
                    enabledOnAgents.map((a) => (
                      <Badge variant="primary" key={a.name}>
                        {a.display_name}
                      </Badge>
                    ))
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {modalAgentKey ? '暂未在智能体中启用' : '由对应业务模块直接调用'}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {viewingSkillDetail && (
              <>
                <div>
                  <div className="mb-1.5 text-xs font-semibold text-foreground">
                    触发关键词
                  </div>
                  {modalTriggers.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {modalTriggers.map((t) => (
                        <Badge variant="neutral" key={t}>
                          {t}
                        </Badge>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-muted-foreground">
                      无特定自然语言触发词（由业务流程或 Agent 显式调用）
                    </div>
                  )}
                </div>

                {Array.isArray(viewingSkillDetail.parameters) && viewingSkillDetail.parameters.length > 0 && (
                  <div>
                    <div className="mb-1.5 text-xs font-semibold text-foreground">
                      输入参数
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {viewingSkillDetail.parameters.map((param) => (
                        <code
                          className="rounded-sm border bg-muted px-2 py-0.5 font-mono text-xs text-body"
                          key={param}
                        >
                          {param}
                        </code>
                      ))}
                    </div>
                  </div>
                )}

                {(viewingSkillDetail.skill_doc || viewingSkillDetail.docstring) && (
                  <div>
                    <div className="mb-1.5 text-xs font-semibold text-foreground">
                      {viewingSkillDetail.skill_doc ? '技能说明文档 (SKILL.md)' : '实现说明'}
                    </div>
                    <pre
                      className="m-0 rounded-md border bg-muted/50 px-3.5 py-3 font-sans text-xs leading-relaxed whitespace-pre-wrap break-words text-body"
                    >
                      {viewingSkillDetail.skill_doc || viewingSkillDetail.docstring}
                    </pre>
                  </div>
                )}
              </>
            )}
          </DialogBody>

          <DialogFooter>
            <Button variant="secondary" type="button" onClick={closeSkillDetailModal}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  };

  return (
    <Tabs
      value={activeView}
      onValueChange={(next) => handleSwitchView(next as AgentSkillPanelView)}
      className="gap-4"
    >
      {/* 顶部工具栏：标题 + 视图切换器 + 恢复全部默认 */}
      <div className="flex flex-wrap items-center justify-between md:gap-3 gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
            <Bot className="size-4 text-primary" />
            <span>智能体模型与技能配置</span>
          </h3>

          <TabsList aria-label="智能体与技能视图切换">
            <TabsTrigger value="agents">
              <Bot />
              <span>按智能体配置</span>
              <TabsCount>{agents.length}</TabsCount>
            </TabsTrigger>
            <TabsTrigger value="skills">
              <Layers />
              <span>全部技能库</span>
              <TabsCount>{skills.length}</TabsCount>
            </TabsTrigger>
          </TabsList>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 md:gap-2">
          {onRefreshAll && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing || resettingAll}
            >
              <RefreshCw />
              <span>{refreshing ? '刷新中...' : '刷新'}</span>
            </Button>
          )}
          {!confirmResetAll ? (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => setConfirmResetAll(true)}
              disabled={resettingAll}
            >
              <RotateCcw />
              <span>恢复全部默认</span>
            </Button>
          ) : (
            <div className="inline-flex items-center gap-1.5">
              <Button
                variant="danger"
                size="sm"
                type="button"
                onClick={() => void handleResetAllAgents()}
                disabled={resettingAll}
              >
                {resettingAll ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <RotateCcw />
                )}
                <span>{resettingAll ? '重置中...' : '确认恢复全部默认'}</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => setConfirmResetAll(false)}
                disabled={resettingAll}
              >
                取消
              </Button>
            </div>
          )}
        </div>
      </div>

      {/* 列表已有数据时刷新失败：保留旧数据并明确提示 */}
      {loadError && (agents.length > 0 || skills.length > 0) && (
        <Alert variant="danger" role="alert">
          <XCircle />
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      )}

      {feedback && (
        <Alert variant={feedback.type === 'success' ? 'success' : 'danger'}>
          {feedback.type === 'success' ? <CheckCircle2 /> : <XCircle />}
          <AlertDescription>{feedback.text}</AlertDescription>
        </Alert>
      )}

      <TabsContent value="agents">{renderAgentConfigView()}</TabsContent>
      <TabsContent value="skills">{renderAllSkillsView()}</TabsContent>
      {renderSkillDetailModal()}
    </Tabs>
  );
}
