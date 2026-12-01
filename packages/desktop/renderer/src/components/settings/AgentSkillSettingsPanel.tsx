import { useState, useEffect, useMemo, useRef } from 'react';
import {
  Bot,
  Save,
  RotateCcw,
  Loader2,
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
import { useResponsive } from '../../hooks/useResponsive';

export type AgentSkillPanelView = 'agents' | 'skills';

export interface AgentSkillSettingsPanelProps {
  agents: AgentModelConfig[];
  skills: SkillSummary[];
  hubProviders: ModelProviderItem[];
  defaultLlmProviderId: string;
  defaultLlmModel: string;
  initialView?: AgentSkillPanelView;
  onViewChange?: (view: AgentSkillPanelView) => void;
  onAgentsChange: (nextAgents: AgentModelConfig[]) => void;
  onRefreshAll?: () => Promise<void>;
  onNavigateToLlm?: () => void;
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
  interpret: '推荐强推理 / 长上下文模型，Temperature 0.1~0.3',
  outline: '推荐综合能力强的模型，Temperature 0.4~0.6',
  content: '推荐长输出能力强的模型，Temperature 0.6~0.8',
  check: '推荐指令遵循强的模型，Temperature 0.1~0.2',
  format: '跟随默认模型，低 Temperature 即可',
  final_check: '推荐强推理模型，Temperature 设为 0.1',
  export: '跟随默认模型，Temperature 设为 0',
};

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
  hubProviders,
  defaultLlmProviderId,
  defaultLlmModel,
  initialView = 'agents',
  onViewChange,
  onAgentsChange,
  onRefreshAll,
  onNavigateToLlm,
}: AgentSkillSettingsPanelProps) {
  const { isMobile } = useResponsive();
  const [activeView, setActiveView] = useState<AgentSkillPanelView>(initialView);
  const [selectedAgentName, setSelectedAgentName] = useState<string>(() => agents[0]?.name || '');
  const [dirtyDrafts, setDirtyDrafts] = useState<Record<string, NormalizedAgentConfig>>({});
  const [savingAgentName, setSavingAgentName] = useState<string>('');
  const [resettingAll, setResettingAll] = useState(false);
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 编辑态辅助 UI 状态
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

  useEffect(() => {
    setActiveView(initialView);
  }, [initialView]);

  useEffect(() => {
    if (agents.length === 0) return;
    setSelectedAgentName((prev) => (prev && agents.some((a) => a.name === prev) ? prev : agents[0].name));
  }, [agents]);

  useEffect(() => {
    if (!viewingSkillSummary) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setViewingSkillSummary(null);
        setViewingSkillDetail(null);
        setViewingSkillError(null);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [viewingSkillSummary]);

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
    const safeTemp = Math.round(clampNumber(draft.temperature, 0, 2) * 100) / 100;
    const safeMaxTokens = Math.round(clampNumber(draft.max_tokens, 256, 200000));
    const safeTopP =
      draft.top_p === null ? null : Math.round(clampNumber(draft.top_p, 0.05, 1) * 100) / 100;
    const safeContextWindow =
      draft.context_window <= 0 ? 0 : Math.round(clampNumber(draft.context_window, 4096, 1000000));
    const safeMemoryWindow = Math.round(clampNumber(draft.memory_window, 0, 50));
    const safeMaxIterations = Math.round(clampNumber(draft.max_iterations, 1, 30));
    const safeSystemPrompt =
      draft.system_prompt.trim() === draft.default_system_prompt.trim() ? '' : draft.system_prompt;
    const cleanedSkills = dedupeStrings(draft.skills);

    setSavingAgentName(draft.name);
    setFeedback(null);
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
      setCustomMaxTokensMode((prev) => ({ ...prev, [draft.name]: false }));
      setCustomTopPMode((prev) => ({ ...prev, [draft.name]: false }));
      setCustomContextMode((prev) => ({ ...prev, [draft.name]: false }));
      setFeedback({ type: 'success', text: `「${draft.display_name}」配置已保存并生效` });
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setFeedback({ type: 'error', text: getApiErrorMessage(e, `保存「${draft.display_name}」配置失败`) });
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
      setCustomMaxTokensMode({});
      setCustomTopPMode({});
      setCustomContextMode({});
      setCustomModelAgent('');
      setCustomModelInput('');
      setConfirmResetAll(false);
      setFeedback({ type: 'success', text: '已将全部智能体的模型、上下文参数、提示词与 Skill 恢复为默认值' });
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
      setViewingSkillError(getApiErrorMessage(e, '加载 Skill 详情失败'));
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

  const renderAgentConfigView = () => {
    if (agents.length === 0) {
      return (
        <section className="bm-card bm-card-pad">
          <div className="bm-empty" style={{ padding: '40px 20px', fontSize: '13px' }}>
            暂无可配置的智能体，请稍后刷新重试
          </div>
        </section>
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
        const desc = (s.description || '').toLowerCase();
        const cat = (s.category || '').toLowerCase();
        const triggers = Array.isArray(s.triggers) ? s.triggers.join(' ').toLowerCase() : '';
        return (
          name.includes(pickerKeyword) ||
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

      return (
        <div key={agent.name} style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* 顶部智能体标题与保存栏 */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: '12px',
              flexWrap: 'wrap',
              paddingBottom: '14px',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0, flex: 1 }}>
              <div
                style={{
                  width: '36px',
                  height: '36px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--color-primary-light)',
                  border: '1px solid var(--color-primary-border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <Bot size={18} color="var(--color-primary)" />
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)', margin: 0 }}>
                    {agent.display_name}
                  </h3>
                  <code
                    style={{
                      fontSize: '11.5px',
                      fontFamily: 'var(--font-mono)',
                      padding: '1px 6px',
                      borderRadius: '4px',
                      background: 'var(--color-surface-muted)',
                      color: 'var(--color-text-secondary)',
                    }}
                  >
                    {agent.name}
                  </code>
                  {selectedAgentDirty && <span className="bm-badge bm-badge-warning">未保存修改</span>}
                </div>
                <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                  {agent.description}
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', flexShrink: 0 }}>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  cursor: 'pointer',
                  fontSize: '12px',
                  height: 'var(--control-height-sm)',
                  padding: '0 10px',
                  borderRadius: 'var(--radius-sm)',
                  border: `1px solid ${agent.enabled ? 'var(--color-success-border)' : 'var(--color-border)'}`,
                  background: agent.enabled ? 'var(--color-success-light)' : 'var(--color-surface-subtle)',
                  color: agent.enabled ? 'var(--color-success)' : 'var(--color-text-secondary)',
                  fontWeight: 500,
                }}
              >
                <input
                  type="checkbox"
                  checked={agent.enabled}
                  onChange={(e) =>
                    updateAgentDraft(agent.name, (prev) => ({ ...prev, enabled: e.target.checked }))
                  }
                  style={{ width: '14px', height: '14px', cursor: 'pointer', accentColor: 'var(--color-success)' }}
                />
                {agent.enabled ? '已启用' : '已停用'}
              </label>

              {selectedAgentDirty && (
                <button
                  type="button"
                  onClick={() => discardAgentDraft(agent.name)}
                  disabled={savingAgentName === agent.name}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  放弃修改
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleSaveAgent(agent)}
                disabled={savingAgentName === agent.name}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                {savingAgentName === agent.name ? (
                  <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Save size={13} />
                )}
                <span>{savingAgentName === agent.name ? '保存中...' : '保存当前智能体配置'}</span>
              </button>
            </div>
          </div>

          {/* 区块一：模型路由与生成参数 */}
          <div
            style={{
              padding: '16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <h4 className="bm-section-title" style={{ fontSize: '14px' }}>
                <Cpu size={15} color="var(--color-primary)" />
                <span>一、模型路由与生成参数</span>
              </h4>
              {recHint && (
                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                  {recHint}
                </span>
              )}
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile
                  ? 'minmax(0, 1fr)'
                  : 'repeat(auto-fit, minmax(min(100%, 250px), 1fr))',
                gap: '14px',
              }}
            >
              <div>
                <label className="bm-label">供应商</label>
                <select
                  value={selectedProviderId}
                  onChange={(e) => handleAgentProviderChange(agent, e.target.value)}
                  className="bm-select"
                  style={{ background: 'var(--color-surface)' }}
                >
                  <option value="">
                    跟随全局默认对话供应商{defaultLlmProvider ? `（${defaultLlmProvider.name}）` : ''}
                  </option>
                  {providerOptions.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.configured ? '' : '（未配置 Key）'}
                    </option>
                  ))}
                </select>
                <div style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '5px' }}>
                  {selectedProviderId
                    ? `使用「${effectiveProvider?.name || selectedProviderId}」接口与密钥`
                    : '留空则跟随默认对话供应商'}
                </div>
              </div>

              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: '6px',
                    gap: '8px',
                  }}
                >
                  <label className="bm-label" style={{ marginBottom: 0 }}>
                    使用模型
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      if (customModelAgent === agent.name) {
                        setCustomModelAgent('');
                      } else {
                        setCustomModelAgent(agent.name);
                        setCustomModelInput(agent.model || '');
                      }
                    }}
                    style={{
                      fontSize: '12px',
                      color: 'var(--color-primary)',
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      padding: 0,
                    }}
                  >
                    {customModelAgent === agent.name ? '返回下拉选择' : '手动填写模型 ID'}
                  </button>
                </div>

                {customModelAgent === agent.name ? (
                  <div style={{ display: 'flex', gap: '8px', flexWrap: isMobile ? 'wrap' : undefined }}>
                    <input
                      type="text"
                      value={customModelInput}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCustomModelInput(val);
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, model: val.trim() }));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          updateAgentDraft(agent.name, (prev) => ({ ...prev, model: customModelInput.trim() }));
                          setCustomModelAgent('');
                        }
                      }}
                      placeholder="输入完整模型 ID（留空跟随默认）"
                      className="bm-input"
                      style={{ flex: 1, background: 'var(--color-surface)' }}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, model: customModelInput.trim() }));
                        setCustomModelAgent('');
                      }}
                      className="bm-btn bm-btn-soft"
                    >
                      确认
                    </button>
                  </div>
                ) : (
                  <select
                    value={agent.model}
                    onChange={(e) =>
                      updateAgentDraft(agent.name, (prev) => ({ ...prev, model: e.target.value }))
                    }
                    className="bm-select"
                    style={{ background: 'var(--color-surface)' }}
                  >
                    <option value="">
                      {selectedProviderId
                        ? `使用该供应商默认模型${providerModels[0] ? `（${providerModels[0]}）` : ''}`
                        : `跟随全局默认模型（推荐${defaultLlmModel ? `：${defaultLlmModel}` : ''}）`}
                    </option>
                    {!agentModelInList && agent.model && (
                      <option value={agent.model}>{agent.model}（当前自定义）</option>
                    )}
                    {providerModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                )}

                <div
                  style={{
                    fontSize: '12px',
                    color: 'var(--color-text-muted)',
                    marginTop: '5px',
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <span>
                    当前：
                    <code
                      style={{
                        background: 'var(--color-surface-muted)',
                        padding: '1px 5px',
                        borderRadius: '4px',
                        color: 'var(--color-text-body)',
                        fontFamily: 'var(--font-mono)',
                      }}
                    >
                      {agent.model || '跟随默认'}
                    </code>
                  </span>
                  {agent.model && (
                    <button
                      type="button"
                      onClick={() => {
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, model: '' }));
                        if (customModelAgent === agent.name) setCustomModelInput('');
                      }}
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-danger)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        padding: 0,
                      }}
                    >
                      清除
                    </button>
                  )}
                  {providerModels.length === 0 && onNavigateToLlm && (
                    <button
                      type="button"
                      onClick={onNavigateToLlm}
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-primary)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        padding: 0,
                        textDecoration: 'underline',
                      }}
                    >
                      前往「模型配置」拉取模型
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile
                  ? 'minmax(0, 1fr)'
                  : 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))',
                gap: '14px',
              }}
            >
              <div>
                <label className="bm-label">生成灵活度 (Temperature)</label>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    height: 'var(--control-height)',
                    padding: '0 10px',
                    border: '1px solid var(--color-border-strong)',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-surface)',
                  }}
                >
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.1"
                    value={Math.min(1, Math.max(0, agent.temperature))}
                    onChange={(e) =>
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        temperature: parseFloat(e.target.value),
                      }))
                    }
                    style={{ flex: 1, cursor: 'pointer', accentColor: 'var(--color-primary)' }}
                  />
                  <input
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    aria-label="Temperature 数值"
                    value={agent.temperature}
                    onChange={(e) => {
                      const parsed = parseFloat(e.target.value);
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        temperature: Number.isNaN(parsed) ? 0 : clampNumber(parsed, 0, 2),
                      }));
                    }}
                    style={{
                      width: '56px',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      padding: '2px 6px',
                      fontSize: '12.5px',
                      textAlign: 'center',
                      fontVariantNumeric: 'tabular-nums',
                      background: 'var(--color-surface-subtle)',
                      color: 'var(--color-text)',
                    }}
                  />
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px' }}>
                  常用 0~1（支持最高 2.0）；低值严谨稳定，高值更具创意
                </div>
              </div>

              <div>
                <label className="bm-label">最大输出长度 (max_tokens)</label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: isMobile ? 'wrap' : undefined }}>
                  <select
                    value={isMaxTokensCustom ? 'custom' : String(agent.max_tokens)}
                    onChange={(e) => {
                      if (e.target.value === 'custom') {
                        setCustomMaxTokensMode((prev) => ({ ...prev, [agent.name]: true }));
                      } else {
                        setCustomMaxTokensMode((prev) => ({ ...prev, [agent.name]: false }));
                        updateAgentDraft(agent.name, (prev) => ({
                          ...prev,
                          max_tokens: parseInt(e.target.value, 10),
                        }));
                      }
                    }}
                    className="bm-select"
                    style={{ flex: 1, background: 'var(--color-surface)' }}
                  >
                    {MAX_TOKENS_PRESETS.map((v) => (
                      <option key={v} value={String(v)}>
                        {v.toLocaleString()} Tokens
                      </option>
                    ))}
                    <option value="custom">自定义...</option>
                  </select>
                  {isMaxTokensCustom && (
                    <input
                      type="number"
                      min={256}
                      max={200000}
                      step={512}
                      value={agent.max_tokens}
                      onChange={(e) => {
                        const parsed = parseInt(e.target.value, 10);
                        updateAgentDraft(agent.name, (prev) => ({
                          ...prev,
                          max_tokens: Number.isNaN(parsed) ? 4096 : parsed,
                        }));
                      }}
                      className="bm-input"
                      style={{ width: '108px', background: 'var(--color-surface)' }}
                    />
                  )}
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px' }}>
                  单次回复最大输出 Token（256 ~ 200,000）
                </div>
              </div>

              <div>
                <label className="bm-label">核采样 (Top-P，可选)</label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: isMobile ? 'wrap' : undefined }}>
                  <select
                    value={isTopPCustom ? 'custom' : agent.top_p === null ? '' : String(agent.top_p)}
                    onChange={(e) => {
                      const val = e.target.value;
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
                    className="bm-select"
                    style={{ flex: 1, background: 'var(--color-surface)' }}
                  >
                    <option value="">跟随模型默认</option>
                    {TOP_P_PRESETS.map((v) => (
                      <option key={v} value={String(v)}>
                        {v}
                      </option>
                    ))}
                    <option value="custom">自定义...</option>
                  </select>
                  {isTopPCustom && (
                    <input
                      type="number"
                      min={0.05}
                      max={1}
                      step={0.05}
                      value={agent.top_p ?? 0.9}
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        if (!raw) {
                          updateAgentDraft(agent.name, (prev) => ({ ...prev, top_p: null }));
                          return;
                        }
                        const parsed = parseFloat(raw);
                        updateAgentDraft(agent.name, (prev) => ({
                          ...prev,
                          top_p: Number.isNaN(parsed) ? null : clampNumber(parsed, 0.05, 1),
                        }));
                      }}
                      className="bm-input"
                      style={{ width: '84px', background: 'var(--color-surface)' }}
                    />
                  )}
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px' }}>
                  控制候选词概率采样范围（0.05 ~ 1.0），留空跟随默认
                </div>
              </div>
            </div>
          </div>

          {/* 区块二：上下文、记忆与提示词设置 */}
          <div
            style={{
              padding: '16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <h4 className="bm-section-title" style={{ fontSize: '14px' }}>
                <SlidersHorizontal size={15} color="var(--color-primary)" />
                <span>二、上下文、记忆与提示词设置</span>
              </h4>
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                真实作用于该智能体的输入裁剪、多轮记忆与系统约束
              </span>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile
                  ? 'minmax(0, 1fr)'
                  : 'repeat(auto-fit, minmax(min(100%, 250px), 1fr))',
                gap: '14px',
              }}
            >
              <div>
                <label className="bm-label">最大输入上下文窗口 (context_window)</label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: isMobile ? 'wrap' : undefined }}>
                  <select
                    value={isContextCustom ? 'custom' : String(agent.context_window)}
                    onChange={(e) => {
                      const val = e.target.value;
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
                    className="bm-select"
                    style={{ flex: 1, background: 'var(--color-surface)' }}
                  >
                    {CONTEXT_WINDOW_PRESETS.map((opt) => (
                      <option key={opt.value} value={String(opt.value)}>
                        {opt.label}
                      </option>
                    ))}
                    <option value="custom">自定义 Tokens...</option>
                  </select>
                  {isContextCustom && (
                    <input
                      type="number"
                      min={4096}
                      max={1000000}
                      step={1024}
                      value={agent.context_window}
                      onChange={(e) => {
                        const parsed = parseInt(e.target.value, 10);
                        updateAgentDraft(agent.name, (prev) => ({
                          ...prev,
                          context_window: Number.isNaN(parsed) ? 0 : Math.max(0, parsed),
                        }));
                      }}
                      className="bm-input"
                      style={{ width: '116px', background: 'var(--color-surface)' }}
                    />
                  )}
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px', lineHeight: 1.45 }}>
                  限制输入文本预算，超限时自动头尾精简中间长文本，防止小窗口模型超长报错（0 = 不额外裁剪）
                </div>
              </div>

              <div>
                <label className="bm-label">多轮对话记忆轮数 (memory_window)</label>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    height: 'var(--control-height)',
                    padding: '0 10px',
                    border: '1px solid var(--color-border-strong)',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-surface)',
                  }}
                >
                  <input
                    type="range"
                    min={0}
                    max={50}
                    step={1}
                    value={agent.memory_window}
                    onChange={(e) =>
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        memory_window: parseInt(e.target.value, 10),
                      }))
                    }
                    style={{ flex: 1, cursor: 'pointer', accentColor: 'var(--color-primary)' }}
                  />
                  <input
                    type="number"
                    min={0}
                    max={50}
                    step={1}
                    aria-label="记忆轮数"
                    value={agent.memory_window}
                    onChange={(e) => {
                      const parsed = parseInt(e.target.value, 10);
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        memory_window: Number.isNaN(parsed) ? 0 : clampNumber(parsed, 0, 50),
                      }));
                    }}
                    style={{
                      width: '56px',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      padding: '2px 6px',
                      fontSize: '12.5px',
                      textAlign: 'center',
                      fontVariantNumeric: 'tabular-nums',
                      background: 'var(--color-surface-subtle)',
                      color: 'var(--color-text)',
                    }}
                  />
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', flexShrink: 0 }}>轮</span>
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px', lineHeight: 1.45 }}>
                  0 ~ 50 轮（默认 10 轮）；设为 0 表示单轮无状态，不保留跨轮记忆
                </div>
              </div>

              <div>
                <label className="bm-label">最大思考与工具迭代步数 (max_iterations)</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    step={1}
                    value={agent.max_iterations}
                    onChange={(e) => {
                      const parsed = parseInt(e.target.value, 10);
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        max_iterations: Number.isNaN(parsed) ? defaultIter : clampNumber(parsed, 1, 30),
                      }));
                    }}
                    className="bm-input"
                    style={{ width: '110px', background: 'var(--color-surface)' }}
                  />
                  <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    默认 {defaultIter} 步
                  </span>
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px', lineHeight: 1.45 }}>
                  控制 ReAct 自主调用工具与推理的最大步数（1 ~ 30 步）
                </div>
              </div>

              <div>
                <label className="bm-label">自动注入项目上下文 (enable_project_context)</label>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    minHeight: 'var(--control-height)',
                    padding: '6px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: `1px solid ${
                      agent.enable_project_context ? 'var(--color-primary-border)' : 'var(--color-border-strong)'
                    }`,
                    background: agent.enable_project_context ? '#f8fbff' : 'var(--color-surface)',
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-body)' }}>
                    {agent.enable_project_context ? '已开启自动注入项目上下文' : '已关闭项目上下文自动注入'}
                  </span>
                  <input
                    type="checkbox"
                    checked={agent.enable_project_context}
                    onChange={(e) =>
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        enable_project_context: e.target.checked,
                      }))
                    }
                    style={{ width: '16px', height: '16px', cursor: 'pointer', accentColor: 'var(--color-primary)', flexShrink: 0 }}
                  />
                </label>
                <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px', lineHeight: 1.45 }}>
                  开启后执行任务时自动注入当前项目的招标解读摘要、大纲结构与章节进度
                </div>
              </div>
            </div>

            {/* 本环节附加业务指令 */}
            <div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  flexWrap: 'wrap',
                  marginBottom: '6px',
                }}
              >
                <label className="bm-label" style={{ marginBottom: 0 }}>
                  本环节附加业务指令 (custom_instructions)
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                    {agent.custom_instructions.length} / 4000
                  </span>
                  {agent.custom_instructions && (
                    <button
                      type="button"
                      onClick={() =>
                        updateAgentDraft(agent.name, (prev) => ({ ...prev, custom_instructions: '' }))
                      }
                      style={{
                        fontSize: '11.5px',
                        color: 'var(--color-danger)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        padding: 0,
                      }}
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>
              <textarea
                rows={3}
                maxLength={4000}
                value={agent.custom_instructions}
                onChange={(e) =>
                  updateAgentDraft(agent.name, (prev) => ({
                    ...prev,
                    custom_instructions: e.target.value,
                  }))
                }
                placeholder="如：我方为软件研发企业，严禁编造硬件生产资质；所有报价单位统一保留两位小数"
                className="bm-textarea"
                style={{ background: 'var(--color-surface)', width: '100%', resize: 'vertical', lineHeight: 1.6 }}
              />
              <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '4px' }}>
                对本环节所有 AI 生成、解读与检查调用自动追加生效（无需修改底层系统提示词即可注入企业口径）。
              </div>
            </div>

            {/* Agent 系统角色提示词 (可展开编辑 + 一键恢复默认) */}
            <div
              style={{
                border: '1px solid var(--color-border)',
                borderRadius: '8px',
                background: 'var(--color-surface)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  padding: '9px 12px',
                  background: isPromptOpen ? 'var(--color-surface-subtle)' : 'var(--color-surface)',
                  borderBottom: isPromptOpen ? '1px solid var(--color-border)' : 'none',
                  flexWrap: 'wrap',
                }}
              >
                <button
                  type="button"
                  onClick={() =>
                    setPromptExpanded((prev) => ({ ...prev, [agent.name]: !prev[agent.name] }))
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    color: 'var(--color-text)',
                    fontSize: '13px',
                    fontWeight: 600,
                  }}
                >
                  {isPromptOpen ? (
                    <ChevronDown size={14} color="var(--color-text-secondary)" />
                  ) : (
                    <ChevronRight size={14} color="var(--color-text-secondary)" />
                  )}
                  <FileText size={13} color="var(--color-primary)" />
                  <span>Agent 系统角色提示词 (system_prompt)</span>
                  <span className={`bm-badge ${isPromptCustomized ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                    {isPromptCustomized ? '已自定义' : '默认'}
                  </span>
                </button>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {isPromptCustomized && (
                    <button
                      type="button"
                      onClick={() =>
                        updateAgentDraft(agent.name, (prev) => ({
                          ...prev,
                          system_prompt: prev.default_system_prompt,
                        }))
                      }
                      className="bm-btn bm-btn-ghost bm-btn-sm"
                      style={{ height: '24px', padding: '0 8px', color: 'var(--color-primary)' }}
                    >
                      <RotateCcw size={12} />
                      <span>恢复默认提示词</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setPromptExpanded((prev) => ({ ...prev, [agent.name]: !prev[agent.name] }))
                    }
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ height: '24px', padding: '0 8px', fontSize: '12px' }}
                  >
                    {isPromptOpen ? '收起' : '展开查看 / 编辑'}
                  </button>
                </div>
              </div>

              {isPromptOpen && (
                <div style={{ padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <textarea
                    rows={7}
                    value={agent.system_prompt}
                    onChange={(e) =>
                      updateAgentDraft(agent.name, (prev) => ({
                        ...prev,
                        system_prompt: e.target.value,
                      }))
                    }
                    placeholder="输入该智能体的系统角色 Prompt（清空并保存将恢复内置默认提示词）"
                    className="bm-textarea"
                    style={{
                      width: '100%',
                      fontFamily: 'var(--font-sans)',
                      fontSize: '12.5px',
                      lineHeight: 1.65,
                      resize: 'vertical',
                    }}
                  />
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                    定义该智能体在多智能体编排与 ReAct 任务执行中的角色职责与输出原则；若只需补充业务规范，推荐优先使用上方「本环节附加业务指令」。
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 区块三：该智能体使用的 Skill（技能绑定与管理） */}
          <div
            style={{
              padding: '16px',
              borderRadius: '10px',
              border: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h4 className="bm-section-title" style={{ fontSize: '14px' }}>
                  <Layers size={15} color="var(--color-primary)" />
                  <span>三、该智能体使用的 Skill</span>
                </h4>
                <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  已启用 {enabledCount} / {unionSkillNames.length}
                </span>
                {skillsDiffFromDefault && <span className="bm-badge bm-badge-warning">已自定义绑定</span>}
              </div>

              <div className="bm-filter-bar">
                {skillsDiffFromDefault && (
                  <button
                    type="button"
                    onClick={handleRestoreDefaultSkills}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <RotateCcw size={12} />
                    <span>恢复默认 Skill</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setShowSkillPicker((prev) => !prev);
                    setSkillPickerQuery('');
                  }}
                  className={`bm-btn bm-btn-sm ${showSkillPicker ? 'bm-btn-primary' : 'bm-btn-soft'}`}
                >
                  <Plus size={13} />
                  <span>{showSkillPicker ? '收起绑定列表' : '绑定其他 Skill'}</span>
                </button>
              </div>
            </div>

            {showSkillPicker && (
              <div
                style={{
                  padding: '12px',
                  borderRadius: '9px',
                  border: '1px solid var(--color-primary-border)',
                  background: 'var(--color-surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                  <div
                    className="bm-search-box"
                    style={{
                      flex: isMobile ? '1 1 100%' : '1 1 240px',
                      maxWidth: isMobile ? '100%' : '380px',
                    }}
                  >
                    <span className="bm-search-icon">
                      <Search size={13} />
                    </span>
                    <input
                      type="text"
                      value={skillPickerQuery}
                      onChange={(e) => setSkillPickerQuery(e.target.value)}
                      placeholder="从全量 Skill 库中搜索名称、描述或触发词..."
                      className="bm-input bm-input-sm"
                    />
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                      可挂载 {candidateExtraSkills.length} 个 Skill
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowSkillPicker(false)}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      aria-label="关闭 Skill 绑定选择器"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {candidateExtraSkills.length === 0 ? (
                  <div style={{ padding: '16px', textAlign: 'center', fontSize: '12.5px', color: 'var(--color-text-muted)' }}>
                    {skillPickerQuery.trim()
                      ? `未找到匹配「${skillPickerQuery}」的可挂载 Skill`
                      : '平台全部 Skill 均已挂载到当前智能体'}
                  </div>
                ) : (
                  <div
                    style={{
                      maxHeight: '240px',
                      overflowY: 'auto',
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 240px), 1fr))',
                      gap: '8px',
                      paddingRight: '2px',
                    }}
                  >
                    {candidateExtraSkills.map((skill) => {
                      const ownerKey = resolveSkillAgentKey(skill);
                      const ownerLabel = ownerKey ? agentDisplayNameMap.get(ownerKey) || ownerKey : '公共平台技能';
                      return (
                        <div
                          key={skill.name}
                          style={{
                            padding: '9px 11px',
                            borderRadius: '8px',
                            border: '1px solid var(--color-border)',
                            background: 'var(--color-surface-subtle)',
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'space-between',
                            gap: '6px',
                          }}
                        >
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                              <span
                                style={{
                                  fontSize: '12.5px',
                                  fontWeight: 600,
                                  fontFamily: 'var(--font-mono)',
                                  color: 'var(--color-text)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={skill.name}
                              >
                                {skill.name}
                              </span>
                              <span className="bm-badge bm-badge-neutral" style={{ fontSize: '10.5px', height: '18px', flexShrink: 0 }}>
                                {ownerLabel}
                              </span>
                            </div>
                            <div
                              style={{
                                fontSize: '11.5px',
                                color: 'var(--color-text-secondary)',
                                marginTop: '3px',
                                lineHeight: 1.45,
                                display: '-webkit-box',
                                WebkitLineClamp: 2,
                                WebkitBoxOrient: 'vertical',
                                overflow: 'hidden',
                              }}
                            >
                              {skill.description || '暂无说明'}
                            </div>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
                            <button
                              type="button"
                              onClick={() => void handleViewSkillDetail(skill)}
                              className="bm-btn bm-btn-ghost bm-btn-sm"
                              style={{ height: '24px', padding: '0 7px', fontSize: '11.5px' }}
                            >
                              <Eye size={11} />
                              <span>详情</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleBindExtraSkill(skill.name)}
                              className="bm-btn bm-btn-soft bm-btn-sm"
                              style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                            >
                              <Plus size={11} />
                              <span>挂载</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {unionSkillNames.length === 0 ? (
              <div
                className="bm-empty"
                style={{
                  padding: '24px 16px',
                  fontSize: '12.5px',
                  background: 'var(--color-surface)',
                  borderRadius: '8px',
                  border: '1px dashed var(--color-border-strong)',
                }}
              >
                该智能体暂未关联 Skill，点击右上角「绑定其他 Skill」可按需挂载能力模块。
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 250px), 1fr))',
                  gap: '10px',
                }}
              >
                {unionSkillNames.map((skillName) => {
                  const meta: SkillSummary = skillByName.get(skillName) || {
                    name: skillName,
                    description: '已绑定技能模块',
                    category: agent.name,
                  };
                  const isChecked = enabledSkillSet.has(skillName);
                  const isDefault = defaultSkillSet.has(skillName);

                  return (
                    <div
                      key={skillName}
                      style={{
                        padding: '11px 13px',
                        borderRadius: '9px',
                        border: `1px solid ${isChecked ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                        background: isChecked ? 'var(--color-surface)' : 'var(--color-surface-muted)',
                        opacity: isChecked ? 1 : 0.72,
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                        gap: '8px',
                        transition: 'border-color var(--transition-fast), opacity var(--transition-fast)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '9px' }}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          aria-label={`启用 Skill ${skillName}`}
                          onChange={(e) => handleToggleSkill(skillName, e.target.checked)}
                          style={{
                            width: '15px',
                            height: '15px',
                            marginTop: '2px',
                            cursor: 'pointer',
                            accentColor: 'var(--color-primary)',
                            flexShrink: 0,
                          }}
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                            <span
                              style={{
                                fontSize: '13px',
                                fontWeight: 600,
                                fontFamily: 'var(--font-mono)',
                                color: 'var(--color-text)',
                                wordBreak: 'break-word',
                              }}
                            >
                              {skillName}
                            </span>
                            <span
                              className={`bm-badge ${isDefault ? 'bm-badge-neutral' : 'bm-badge-primary'}`}
                              style={{ height: '18px', fontSize: '10.5px' }}
                            >
                              {isDefault ? '默认归属' : '额外挂载'}
                            </span>
                            {typeof meta.requires_llm === 'boolean' && (
                              <span
                                className={`bm-badge ${meta.requires_llm ? 'bm-badge-warning' : 'bm-badge-success'}`}
                                style={{ height: '18px', fontSize: '10.5px' }}
                              >
                                {meta.requires_llm ? 'AI 模型' : '本地规则'}
                              </span>
                            )}
                          </div>
                          <div
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              lineHeight: 1.5,
                              marginTop: '4px',
                            }}
                          >
                            {meta.description || '暂无说明'}
                          </div>
                        </div>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          paddingTop: '6px',
                          borderTop: '1px solid var(--color-surface-muted)',
                        }}
                      >
                        <span
                          style={{
                            fontSize: '11.5px',
                            color: isChecked ? 'var(--color-success)' : 'var(--color-text-muted)',
                            fontWeight: 500,
                          }}
                        >
                          {isChecked ? '已授权调用' : '已取消启用'}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleViewSkillDetail(meta)}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                          style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                        >
                          <Eye size={12} />
                          <span>查看详情</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 底部保存条 */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              flexWrap: 'wrap',
              paddingTop: '12px',
              borderTop: '1px solid var(--color-border)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              <span>保存后立即对「{agent.display_name}」的后续调用与技能工具授权生效。</span>
              {selectedAgentDirty && <span className="bm-badge bm-badge-warning">有未保存修改</span>}
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                width: isMobile ? '100%' : undefined,
              }}
            >
              {selectedAgentDirty && (
                <button
                  type="button"
                  onClick={() => discardAgentDraft(agent.name)}
                  disabled={savingAgentName === agent.name}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  放弃修改
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleSaveAgent(agent)}
                disabled={savingAgentName === agent.name}
                className="bm-btn bm-btn-primary"
                style={isMobile ? { flex: 1, justifyContent: 'center' } : undefined}
              >
                {savingAgentName === agent.name ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Save size={14} />
                )}
                <span>{savingAgentName === agent.name ? '保存中...' : '保存当前智能体配置'}</span>
              </button>
            </div>
          </div>
        </div>
      );
    };

    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '280px minmax(0, 1fr)',
          gap: isMobile ? '14px' : '18px',
          alignItems: 'start',
        }}
      >
        {/* 左侧智能体列表（移动端为顶部紧凑横向选择器） */}
        <div className="bm-card bm-card-pad-sm" style={{ minWidth: 0 }}>
          <div className="bm-card-header" style={{ marginBottom: '10px' }}>
            <h4 className="bm-section-title" style={{ fontSize: '14px' }}>
              <span>智能体列表</span>
              <span className="bm-tab-count">{agents.length}</span>
            </h4>
          </div>
          <div
            style={
              isMobile
                ? {
                    display: 'flex',
                    flexDirection: 'row',
                    gap: '8px',
                    overflowX: 'auto',
                    paddingBottom: '4px',
                    WebkitOverflowScrolling: 'touch',
                  }
                : { display: 'flex', flexDirection: 'column', gap: '7px' }
            }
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
                  style={{
                    padding: isMobile ? '8px 10px' : '10px 12px',
                    borderRadius: 'var(--radius-md)',
                    cursor: 'pointer',
                    border: `1px solid ${isSelected ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                    borderLeft: isSelected ? '3px solid var(--color-primary)' : '1px solid var(--color-border)',
                    background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                    opacity: effective.enabled ? 1 : 0.62,
                    transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                    ...(isMobile ? { minWidth: '196px', maxWidth: '230px', flexShrink: 0 } : {}),
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                    <div
                      style={{
                        fontSize: '13px',
                        fontWeight: 600,
                        color: isSelected ? 'var(--color-primary-hover)' : 'var(--color-text)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        minWidth: 0,
                      }}
                    >
                      <Bot
                        size={14}
                        color={effective.enabled ? 'var(--color-primary)' : 'var(--color-text-muted)'}
                        style={{ flexShrink: 0 }}
                      />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {effective.display_name}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                      {dirty && (
                        <span className="bm-badge bm-badge-warning" style={{ height: '18px', fontSize: '10.5px' }}>
                          未保存
                        </span>
                      )}
                      {!effective.enabled && (
                        <span className="bm-badge bm-badge-neutral" style={{ height: '18px', fontSize: '10.5px' }}>
                          停用
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    style={{
                      fontSize: '12px',
                      color: 'var(--color-text-secondary)',
                      marginTop: '4px',
                      paddingLeft: isMobile ? 0 : '20px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {agentProvider ? `${agentProvider.name} · ` : ''}
                    {effective.model || '跟随全局默认模型'}
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '5px',
                      flexWrap: 'wrap',
                      marginTop: '6px',
                      paddingLeft: isMobile ? 0 : '20px',
                    }}
                  >
                    <span
                      className={`bm-badge ${effective.skills.length > 0 ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                      style={{ height: '19px', fontSize: '10.5px', fontVariantNumeric: 'tabular-nums' }}
                    >
                      已绑定 {effective.skills.length} 个 Skill
                    </span>
                    {ctxBadge && (
                      <span
                        className="bm-badge bm-badge-neutral"
                        style={{ height: '19px', fontSize: '10.5px', fontVariantNumeric: 'tabular-nums' }}
                      >
                        {ctxBadge}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* 右侧当前智能体详细配置卡片 */}
        <div className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
          {selectedAgent ? renderSelectedDetail(selectedAgent) : null}
        </div>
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
      const desc = String(skill.description || '').toLowerCase();
      const cat = String(skill.category || '').toLowerCase();
      const triggers = Array.isArray(skill.triggers)
        ? skill.triggers.map((t) => String(t).toLowerCase()).join(' ')
        : '';
      return (
        name.includes(keyword) ||
        desc.includes(keyword) ||
        cat.includes(keyword) ||
        triggers.includes(keyword)
      );
    });

    return (
      <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="bm-card-header" style={{ marginBottom: 0, alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <Layers size={15} color="var(--color-primary)" />
              <span>平台已注册 Skill 库</span>
              <span className="bm-tab-count">
                {filteredSkills.length === skills.length
                  ? skills.length
                  : `${filteredSkills.length} / ${skills.length}`}
              </span>
            </h3>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              width: isMobile ? '100%' : undefined,
            }}
          >
            <select
              aria-label="按所属智能体筛选 Skill"
              value={libraryAgentFilter}
              onChange={(e) => setLibraryAgentFilter(e.target.value)}
              className="bm-select bm-select-sm"
              style={{
                width: isMobile ? '100%' : 'auto',
                minWidth: isMobile ? 0 : '175px',
                maxWidth: '100%',
              }}
            >
              <option value="all">全部智能体与公共技能 ({skills.length})</option>
              {agents.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.display_name}
                </option>
              ))}
              <option value="__public__">公共平台技能 ({publicSkillsCount})</option>
            </select>

            <div className="bm-search-box" style={{ width: isMobile ? '100%' : '240px', maxWidth: '100%' }}>
              <span className="bm-search-icon">
                <Search size={13} />
              </span>
              <input
                type="text"
                value={libraryQuery}
                onChange={(e) => setLibraryQuery(e.target.value)}
                placeholder="筛选 Skill 名称、分类或触发词..."
                className="bm-input bm-input-sm"
              />
            </div>
          </div>
        </div>

        {skills.length === 0 ? (
          <div className="bm-empty" style={{ padding: '40px 20px', fontSize: '13px' }}>
            暂无注册的 Skill
          </div>
        ) : filteredSkills.length === 0 ? (
          <div className="bm-empty" style={{ padding: '32px 20px', fontSize: '13px' }}>
            未找到符合当前筛选条件的 Skill
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))',
              gap: '12px',
              alignItems: 'stretch',
            }}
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
                  key={`${name}-${i}`}
                  style={{
                    padding: '14px 16px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '10px',
                    background: 'var(--color-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '10px',
                    height: '100%',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                      <div
                        style={{
                          fontSize: '14px',
                          fontWeight: 600,
                          fontFamily: 'var(--font-mono)',
                          color: 'var(--color-text)',
                          lineHeight: 1.4,
                          wordBreak: 'break-word',
                        }}
                      >
                        {name}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                        <span className="bm-badge bm-badge-primary">{category}</span>
                        {typeof skill.requires_llm === 'boolean' && (
                          <span
                            className={`bm-badge ${skill.requires_llm ? 'bm-badge-warning' : 'bm-badge-success'}`}
                          >
                            {skill.requires_llm ? 'AI 模型' : '本地规则'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.55 }}>
                      {desc}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>启用智能体：</span>
                      {enabledAgents.length > 0 ? (
                        enabledAgents.map((a) => (
                          <button
                            key={a.name}
                            type="button"
                            onClick={() => {
                              setSelectedAgentName(a.name);
                              handleSwitchView('agents');
                            }}
                            title={`前往配置「${a.display_name}」`}
                            className="bm-badge bm-badge-neutral"
                            style={{
                              cursor: 'pointer',
                              border: '1px solid var(--color-border-strong)',
                              background: 'var(--color-surface-subtle)',
                              height: '20px',
                              fontSize: '11px',
                            }}
                          >
                            <Bot size={11} />
                            <span>{a.display_name}</span>
                          </button>
                        ))
                      ) : ownerKey === null ? (
                        <span className="bm-badge bm-badge-neutral" style={{ height: '20px', fontSize: '11px' }}>
                          公共平台技能
                        </span>
                      ) : (
                        <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                          暂未被智能体启用
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--color-surface-muted)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flexWrap: 'wrap' }}>
                      {version && (
                        <span className="bm-badge bm-badge-neutral" style={{ fontFamily: 'var(--font-mono)', fontSize: '11px' }}>
                          v{version}
                        </span>
                      )}
                      {triggers.length > 0 && (
                        <span style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                          {triggers.length} 个触发词
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleViewSkillDetail(skill)}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{ flexShrink: 0 }}
                    >
                      <Eye size={13} />
                      <span>查看详情</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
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
      <div
        onClick={(e) => {
          if (e.target === e.currentTarget) closeSkillDetailModal();
        }}
        style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(15, 23, 42, 0.42)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: isMobile ? '12px' : '16px',
        }}
      >
        <div
          className="bm-card bm-card-pad"
          style={{
            width: 'min(660px, calc(100vw - 24px))',
            maxWidth: 'calc(100vw - 24px)',
            maxHeight: '88dvh',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
            boxShadow: 'var(--shadow-popover)',
            overflow: 'hidden',
          }}
        >
          <div className="bm-card-header" style={{ marginBottom: 0, flexShrink: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
              <h3 className="bm-section-title" style={{ fontSize: '16px' }}>
                <Layers size={16} color="var(--color-primary)" />
                <span style={{ fontFamily: 'var(--font-mono)', wordBreak: 'break-word' }}>{modalName}</span>
              </h3>
              <span className="bm-badge bm-badge-primary">{modalCategory}</span>
              {modalVersion && (
                <span className="bm-badge bm-badge-neutral" style={{ fontFamily: 'var(--font-mono)' }}>
                  v{modalVersion}
                </span>
              )}
              {typeof effectiveRequiresLlm === 'boolean' && (
                <span
                  className={`bm-badge ${effectiveRequiresLlm ? 'bm-badge-warning' : 'bm-badge-success'}`}
                >
                  {effectiveRequiresLlm ? 'AI 模型处理' : '本地规则处理'}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={closeSkillDetailModal}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              aria-label="关闭 Skill 详情"
            >
              <X size={15} />
            </button>
          </div>

          <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '14px', paddingRight: '2px' }}>
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                fontSize: '13px',
                color: 'var(--color-text-body)',
                lineHeight: 1.6,
              }}
            >
              {modalDesc}
            </div>

            {viewingSkillLoading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                <span>正在加载 Skill 详细配置与说明...</span>
              </div>
            )}

            {viewingSkillError && (
              <div className="bm-callout bm-callout-danger" style={{ fontSize: '12px', padding: '9px 12px' }}>
                <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{viewingSkillError}</span>
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
                gap: '10px',
              }}
            >
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-surface)',
                }}
              >
                <div style={{ fontSize: '11px', color: 'var(--color-text-muted)', marginBottom: '4px' }}>
                  默认归属智能体
                </div>
                <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text)' }}>
                  {matchedAgent
                    ? matchedAgent.display_name
                    : effectiveRequiresLlm === false
                      ? '公共平台技能（纯本地规则）'
                      : '公共平台技能 / 默认全局对话模型'}
                </div>
              </div>

              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-surface)',
                }}
              >
                <div style={{ fontSize: '11px', color: 'var(--color-text-muted)', marginBottom: '4px' }}>
                  当前已启用的智能体
                </div>
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {enabledOnAgents.length > 0 ? (
                    enabledOnAgents.map((a) => (
                      <span key={a.name} className="bm-badge bm-badge-primary">
                        {a.display_name}
                      </span>
                    ))
                  ) : (
                    <span style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
                      {modalAgentKey ? '暂未在智能体中启用' : '由对应业务模块直接调用'}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {viewingSkillDetail && (
              <>
                <div>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                    触发关键词
                  </div>
                  {modalTriggers.length > 0 ? (
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      {modalTriggers.map((t) => (
                        <span key={t} className="bm-badge bm-badge-neutral">
                          {t}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                      无特定自然语言触发词（由业务流程或 Agent 显式调用）
                    </div>
                  )}
                </div>

                {Array.isArray(viewingSkillDetail.parameters) && viewingSkillDetail.parameters.length > 0 && (
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                      输入参数
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      {viewingSkillDetail.parameters.map((param) => (
                        <code
                          key={param}
                          style={{
                            fontSize: '12px',
                            fontFamily: 'var(--font-mono)',
                            padding: '2px 8px',
                            borderRadius: 'var(--radius-sm)',
                            background: 'var(--color-surface-muted)',
                            border: '1px solid var(--color-border)',
                            color: 'var(--color-text-body)',
                          }}
                        >
                          {param}
                        </code>
                      ))}
                    </div>
                  </div>
                )}

                {(viewingSkillDetail.skill_doc || viewingSkillDetail.docstring) && (
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                      {viewingSkillDetail.skill_doc ? '技能说明文档 (SKILL.md)' : '实现说明'}
                    </div>
                    <pre
                      style={{
                        margin: 0,
                        padding: '12px 14px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        background: 'var(--color-surface-subtle)',
                        fontSize: '12px',
                        lineHeight: 1.65,
                        color: 'var(--color-text-body)',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        fontFamily: 'var(--font-sans)',
                      }}
                    >
                      {viewingSkillDetail.skill_doc || viewingSkillDetail.docstring}
                    </pre>
                  </div>
                )}
              </>
            )}
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', flexShrink: 0, paddingTop: '4px' }}>
            <button type="button" onClick={closeSkillDetailModal} className="bm-btn bm-btn-secondary">
              关闭
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* 顶部工具栏：标题 + 视图切换器 + 恢复全部默认 */}
      <div className="bm-toolbar" style={{ flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <h3 className="bm-section-title">
            <Bot size={15} color="var(--color-primary)" />
            <span>智能体模型与 Skill 配置</span>
          </h3>

          <div
            className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
            role="tablist"
            aria-label="智能体与 Skill 视图切换"
            style={isMobile ? { maxWidth: '100%' } : undefined}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'agents'}
              onClick={() => handleSwitchView('agents')}
              className={`bm-segmented-item${activeView === 'agents' ? ' is-active' : ''}`}
            >
              <Bot size={13} />
              <span>按智能体配置</span>
              <span className="bm-tab-count">{agents.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === 'skills'}
              onClick={() => handleSwitchView('skills')}
              className={`bm-segmented-item${activeView === 'skills' ? ' is-active' : ''}`}
            >
              <Layers size={13} />
              <span>全部 Skill 库</span>
              <span className="bm-tab-count">{skills.length}</span>
            </button>
          </div>
        </div>

        <div className="bm-filter-bar">
          {onRefreshAll && (
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing || resettingAll}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RefreshCw size={13} />
              <span>{refreshing ? '刷新中...' : '刷新'}</span>
            </button>
          )}
          {!confirmResetAll ? (
            <button
              type="button"
              onClick={() => setConfirmResetAll(true)}
              disabled={resettingAll}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RotateCcw size={13} />
              <span>恢复全部默认</span>
            </button>
          ) : (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                onClick={() => void handleResetAllAgents()}
                disabled={resettingAll}
                className="bm-btn bm-btn-danger bm-btn-sm"
              >
                {resettingAll ? (
                  <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <RotateCcw size={13} />
                )}
                <span>{resettingAll ? '重置中...' : '确认恢复全部默认'}</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmResetAll(false)}
                disabled={resettingAll}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                取消
              </button>
            </div>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`bm-callout ${
            feedback.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          ) : (
            <XCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          )}
          <span>{feedback.text}</span>
        </div>
      )}

      {activeView === 'agents' ? renderAgentConfigView() : renderAllSkillsView()}
      {renderSkillDetailModal()}
    </div>
  );
}
