import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Settings,
  Loader2,
  CheckCircle2,
  XCircle,
  Bot,
  Save,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Cpu,
  Shield,
  Plus,
  Trash2,
  Users,
  UserPlus,
  X,
  Server,
  Laptop,
  RefreshCw,
  AlertCircle,
  ExternalLink,
  Search,
  Database,
  BookOpen,
  ArrowRight,
} from 'lucide-react';
import {
  llmApi,
  skillApi,
  rbacApi,
  authApi,
  checkHealth,
  formatDbType,
  getApiBase,
  getApiErrorMessage,
  inferLocalPortFromBase,
  isLocalApiBase,
  normalizeApiBase,
  setApiBase as setServerApiBase,
  type BackendStatus,
  type ConnectionMode,
  type EmbeddingPresetInfo,
  type HealthCheckResponse,
  type LlmProtocol,
  type LlmProtocolInfo,
  type LlmProviderInfo,
} from '../services/api';
import { DEFAULT_LOCAL_USER, useAppStore } from '../stores/appStore';

type SettingsTab = 'agents' | 'llm' | 'connection' | 'rbac' | 'skills';

const CONNECTION_MODE_STORAGE_KEY = 'bidmaster_connection_mode';

const DEFAULT_LLM_PROTOCOLS: LlmProtocolInfo[] = [
  {
    id: 'openai',
    name: 'OpenAI Chat Completions (/v1/chat/completions)',
    endpoint_hint: '/v1/chat/completions',
    default_base: 'https://api.openai.com/v1',
  },
  {
    id: 'openai_responses',
    name: 'OpenAI Responses (/v1/responses)',
    endpoint_hint: '/v1/responses',
    default_base: 'https://api.openai.com/v1',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Messages (/v1/messages)',
    endpoint_hint: '/v1/messages',
    default_base: 'https://api.anthropic.com',
  },
];

const LLM_PROTOCOL_BADGE: Record<LlmProtocol, { label: string; bg: string; color: string; border: string }> = {
  openai: { label: 'OpenAI Chat', bg: '#eff6ff', color: '#1d4ed8', border: '#bfdbfe' },
  openai_responses: { label: 'Responses', bg: '#f5f3ff', color: '#6d28d9', border: '#ddd6fe' },
  anthropic: { label: 'Anthropic', bg: '#fff7ed', color: '#c2410c', border: '#fed7aa' },
};

const DEFAULT_LLM_PROVIDERS: LlmProviderInfo[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai',
    api_base: 'https://api.deepseek.com',
    models: [],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    protocol: 'openai_responses',
    api_base: 'https://api.openai.com/v1',
    models: [],
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    protocol: 'openai',
    api_base: 'https://api.siliconflow.cn/v1',
    models: [],
  },
  {
    id: 'dashscope',
    name: '阿里百炼',
    protocol: 'openai',
    api_base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [],
  },
  {
    id: 'ollama',
    name: 'Ollama (本地)',
    protocol: 'openai',
    api_base: 'http://localhost:11434/v1',
    models: [],
  },
  {
    id: 'custom',
    name: '自定义中转 / 聚合网关',
    protocol: 'openai',
    api_base: '',
    models: [],
  },
];

const DEFAULT_EMBEDDING_PRESETS: EmbeddingPresetInfo[] = [
  {
    id: 'siliconflow',
    name: '硅基流动',
    mode: 'api',
    protocol: 'openai',
    api_base: 'https://api.siliconflow.cn/v1',
    models: [],
  },
  {
    id: 'dashscope',
    name: '阿里百炼',
    mode: 'api',
    protocol: 'openai',
    api_base: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    mode: 'api',
    protocol: 'openai',
    api_base: 'https://api.openai.com/v1',
    models: [],
  },
  {
    id: 'ollama',
    name: 'Ollama（本地服务）',
    mode: 'api',
    protocol: 'openai',
    api_base: 'http://localhost:11434/v1',
    models: [],
  },
  {
    id: 'custom',
    name: '自定义 Embedding 接口',
    mode: 'api',
    protocol: 'openai',
    api_base: '',
    models: [],
  },
];

function normalizeLlmProtocol(raw?: string | null): LlmProtocol {
  if (raw === 'openai_responses' || raw === 'anthropic') {
    return raw;
  }
  return 'openai';
}

function isOpenAiFamilyProtocol(protocol: LlmProtocol): boolean {
  return protocol === 'openai' || protocol === 'openai_responses';
}

function getHostnameSafe(url: string): string {
  if (!url) return '';
  try {
    const normalized = /^https?:\/\//i.test(url) ? url : `http://${url}`;
    return new URL(normalized).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLocalHostUrl(url: string): boolean {
  const host = getHostnameSafe(url);
  return ['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(host);
}

function detectLlmProviderId(
  providersList: LlmProviderInfo[],
  protocol: LlmProtocol,
  currentApiBase: string,
): string {
  const currentHost = getHostnameSafe(currentApiBase);
  if (currentHost) {
    const matchedExact = providersList.find(
      (p) => p.api_base && getHostnameSafe(p.api_base) === currentHost && normalizeLlmProtocol(p.protocol) === protocol,
    );
    if (matchedExact) return matchedExact.id;

    const matchedByHost = providersList.find((p) => p.api_base && getHostnameSafe(p.api_base) === currentHost);
    if (matchedByHost) return matchedByHost.id;

    if (providersList.some((p) => p.id === 'custom')) {
      return 'custom';
    }
  }

  const matchedByProtocol = providersList.find(
    (p) => p.id !== 'custom' && normalizeLlmProtocol(p.protocol) === protocol,
  );
  if (matchedByProtocol) return matchedByProtocol.id;
  if (protocol === 'anthropic' && providersList.some((p) => p.id === 'custom')) {
    return 'custom';
  }
  return providersList[0]?.id || 'deepseek';
}

function detectEmbeddingPresetId(
  presets: EmbeddingPresetInfo[],
  currentApiBase: string,
): string {
  const currentHost = getHostnameSafe(currentApiBase);
  if (currentHost) {
    const matched = presets.find((p) => p.api_base && getHostnameSafe(p.api_base) === currentHost);
    if (matched) return matched.id;
    if (presets.some((p) => p.id === 'custom')) {
      return 'custom';
    }
  }
  return presets[0]?.id || 'siliconflow';
}

function resolveTabParam(param: string | null, authRequired: boolean): SettingsTab | null {
  if (param === 'agents' || param === 'llm' || param === 'connection' || param === 'skills') {
    return param;
  }
  if (param === 'rbac') {
    return authRequired ? 'rbac' : 'agents';
  }
  return null;
}

interface AgentModel {
  name: string;
  display_name: string;
  description: string;
  model: string;
  temperature: number;
  max_tokens: number;
  enabled: boolean;
}

interface RbacRole {
  id: string;
  name: string;
  display_name: string;
  description: string;
  permissions?: RbacPermission[];
  users?: RbacUser[];
}

interface RbacPermission {
  id: string;
  code: string;
  name: string;
  description: string;
  category: string;
}

interface RbacUser {
  id: string;
  name: string;
  email: string;
  roles?: Array<{ id: string; name: string; display_name: string }>;
}

export default function SettingsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    authRequired,
    dbType,
    setAuthRequired,
    setDbType,
    setUser,
    setToken,
    setCurrentProject,
    setProjects,
    logout,
  } = useAppStore();

  const [activeTab, setActiveTab] = useState<SettingsTab>(
    () => resolveTabParam(searchParams.get('tab'), authRequired) || 'agents'
  );

  // 服务连接页签状态
  const isElectron = typeof window !== 'undefined' && Boolean(window.electronAPI);
  const [connActiveMode, setConnActiveMode] = useState<ConnectionMode>(() =>
    isLocalApiBase(getApiBase()) ? 'local' : 'remote'
  );
  const [connActiveApiBase, setConnActiveApiBase] = useState<string>(() => getApiBase());
  const [connDraftMode, setConnDraftMode] = useState<ConnectionMode>(() =>
    isLocalApiBase(getApiBase()) ? 'local' : 'remote'
  );
  const [connDraftRemoteUrl, setConnDraftRemoteUrl] = useState<string>(() => {
    const initial = getApiBase();
    return isLocalApiBase(initial) ? '' : initial;
  });
  const [connDraftLocalPort, setConnDraftLocalPort] = useState<string>(() =>
    String(inferLocalPortFromBase(getApiBase()))
  );
  const [connBackendStatus, setConnBackendStatus] = useState<BackendStatus | null>(null);
  const [connHealth, setConnHealth] = useState<HealthCheckResponse | null>(null);
  const [connHealthChecking, setConnHealthChecking] = useState(false);
  const [connHealthError, setConnHealthError] = useState<string | null>(null);
  const [connTesting, setConnTesting] = useState(false);
  const [connTestResult, setConnTestResult] = useState<{
    ok: boolean;
    degraded?: boolean;
    message: string;
    dbType?: string;
    authRequired?: boolean;
    latencyMs?: number;
  } | null>(null);
  const [connSaving, setConnSaving] = useState(false);
  const [connFeedback, setConnFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [connRestarting, setConnRestarting] = useState(false);
  const connPollTimerRef = useRef<number | null>(null);

  const [llmProtocols, setLlmProtocols] = useState<LlmProtocolInfo[]>(DEFAULT_LLM_PROTOCOLS);
  const [llmProtocol, setLlmProtocol] = useState<LlmProtocol>('openai');
  const [apiKey, setApiKey] = useState('');
  const [apiBase, setApiBase] = useState('');
  const [model, setModel] = useState('');
  const [providers, setProviders] = useState<LlmProviderInfo[]>(DEFAULT_LLM_PROVIDERS);
  const [fetchedLlmModels, setFetchedLlmModels] = useState<string[]>([]);
  const [llmHasApiKey, setLlmHasApiKey] = useState(false);
  const [llmApiKeyMasked, setLlmApiKeyMasked] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState('deepseek');
  const [customModel, setCustomModel] = useState('');
  const [useCustomModel, setUseCustomModel] = useState(false);
  const [llmModelFilter, setLlmModelFilter] = useState('');
  const [fetchingLlmModels, setFetchingLlmModels] = useState(false);
  const [llmFetchResult, setLlmFetchResult] = useState<{ success: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [tokenUsage, setTokenUsage] = useState<Record<string, unknown> | null>(null);
  const [savingDefault, setSavingDefault] = useState(false);
  const llmInitializedRef = useRef(false);
  const llmFetchSeqRef = useRef(0);
  const savedLlmConfigRef = useRef<{ protocol: LlmProtocol; model: string; api_base: string } | null>(null);

  // Embedding 向量模型配置状态（知识库专用）
  const [embModel, setEmbModel] = useState('');
  const [embApiBase, setEmbApiBase] = useState('');
  const [embApiKey, setEmbApiKey] = useState('');
  const [embHasApiKey, setEmbHasApiKey] = useState(false);
  const [embApiKeyMasked, setEmbApiKeyMasked] = useState('');
  const [embPresets, setEmbPresets] = useState<EmbeddingPresetInfo[]>(DEFAULT_EMBEDDING_PRESETS);
  const [fetchedEmbModels, setFetchedEmbModels] = useState<string[]>([]);
  const [selectedEmbPresetId, setSelectedEmbPresetId] = useState('siliconflow');
  const [embUseCustomModel, setEmbUseCustomModel] = useState(false);
  const [embModelFilter, setEmbModelFilter] = useState('');
  const [fetchingEmbModels, setFetchingEmbModels] = useState(false);
  const [embFetchResult, setEmbFetchResult] = useState<{ success: boolean; message: string } | null>(null);
  const [testingEmb, setTestingEmb] = useState(false);
  const [savingEmb, setSavingEmb] = useState(false);
  const [embTestResult, setEmbTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const embInitializedRef = useRef(false);
  const embFetchSeqRef = useRef(0);
  const savedEmbConfigRef = useRef<{
    model: string;
    api_base: string;
  } | null>(null);

  const [agents, setAgents] = useState<AgentModel[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsSaving, setAgentsSaving] = useState<string>('');
  const [agentsMessage, setAgentsMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [expandedAgent, setExpandedAgent] = useState<string>('');

  const [skills, setSkills] = useState<Array<Record<string, unknown>>>([]);

  const [rbacRoles, setRbacRoles] = useState<RbacRole[]>([]);
  const [rbacPermissions, setRbacPermissions] = useState<RbacPermission[]>([]);
  const [rbacUsers, setRbacUsers] = useState<RbacUser[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [rbacLoading, setRbacLoading] = useState(false);
  const [rbacMessage, setRbacMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const [showCreateRoleDialog, setShowCreateRoleDialog] = useState(false);
  const [newRoleName, setNewRoleName] = useState('');
  const [newRoleDisplayName, setNewRoleDisplayName] = useState('');
  const [newRoleDescription, setNewRoleDescription] = useState('');
  const [showCreateUserDialog, setShowCreateUserDialog] = useState(false);
  const [newUserName, setNewUserName] = useState('');
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [editingUserId, setEditingUserId] = useState<string>('');
  const [editUserName, setEditUserName] = useState('');
  const [editUserEmail, setEditUserEmail] = useState('');
  const [deleteConfirmId, setDeleteConfirmId] = useState<string>('');

  const clearConnPollTimer = useCallback(() => {
    if (connPollTimerRef.current !== null) {
      window.clearInterval(connPollTimerRef.current);
      connPollTimerRef.current = null;
    }
  }, []);

  const syncStoreFromConnHealth = useCallback(
    (data: HealthCheckResponse, base: string) => {
      const resolvedDbType = data.db_type || (isLocalApiBase(base) ? 'sqlite' : 'postgresql');
      const required =
        typeof data.auth_required === 'boolean'
          ? data.auth_required
          : resolvedDbType.toLowerCase() !== 'sqlite';
      setAuthRequired(required);
      setDbType(resolvedDbType);
      if (!required) {
        if (!useAppStore.getState().user) {
          setUser(DEFAULT_LOCAL_USER);
        }
        authApi
          .me()
          .then((res) => {
            if (!useAppStore.getState().authRequired && res.data?.id) {
              setUser(res.data);
            }
          })
          .catch(() => undefined);
      }
      return { required, resolvedDbType };
    },
    [setAuthRequired, setDbType, setUser]
  );

  const refreshConnectionHealth = useCallback(
    async (targetBase?: string) => {
      const base = targetBase || getApiBase();
      setConnHealthChecking(true);
      try {
        const data = await checkHealth(base);
        setConnHealth(data);
        setConnHealthError(null);
        syncStoreFromConnHealth(data, base);
        return data;
      } catch (err: unknown) {
        setConnHealth(null);
        setConnHealthError(getApiErrorMessage(err, '无法连接到后端服务'));
        return null;
      } finally {
        setConnHealthChecking(false);
      }
    },
    [syncStoreFromConnHealth]
  );

  const startConnBackendPolling = useCallback(
    (targetBase: string) => {
      clearConnPollTimer();
      if (!window.electronAPI?.getBackendStatus) return;

      let attempts = 0;
      connPollTimerRef.current = window.setInterval(async () => {
        attempts += 1;
        try {
          const status = await window.electronAPI!.getBackendStatus();
          setConnBackendStatus(status);
          if (status.state === 'running' || status.state === 'external') {
            clearConnPollTimer();
            if (status.health && typeof status.health.auth_required === 'boolean') {
              setConnHealth(status.health);
              setConnHealthError(null);
              syncStoreFromConnHealth(status.health, targetBase);
            } else {
              await refreshConnectionHealth(targetBase);
            }
            return;
          }
          if (status.state !== 'starting' || attempts >= 20) {
            clearConnPollTimer();
            if (status.state === 'error' && status.error) {
              setConnHealth(null);
              setConnHealthError(status.error);
            }
          }
        } catch {
          if (attempts >= 20) clearConnPollTimer();
        }
      }, 1500);
    },
    [clearConnPollTimer, refreshConnectionHealth, syncStoreFromConnHealth]
  );

  const loadConnectionState = useCallback(async () => {
    if (window.electronAPI?.getConfig) {
      try {
        const cfg = await window.electronAPI.getConfig();
        setConnActiveMode(cfg.mode);
        setConnDraftMode(cfg.mode);
        setConnDraftRemoteUrl(cfg.remoteApiUrl || '');
        setConnDraftLocalPort(String(cfg.localPort || 8000));
        const applied = setServerApiBase(cfg.effectiveApiBase);
        setConnActiveApiBase(applied);

        const status = await window.electronAPI.getBackendStatus();
        setConnBackendStatus(status);

        if (cfg.mode === 'local' && status.state === 'starting') {
          startConnBackendPolling(applied);
        } else if (
          status.health &&
          typeof status.health.auth_required === 'boolean' &&
          (status.state === 'running' || status.state === 'external')
        ) {
          setConnHealth(status.health);
          setConnHealthError(null);
          syncStoreFromConnHealth(status.health, applied);
        } else {
          await refreshConnectionHealth(applied);
        }
        return;
      } catch {
        // 回退到浏览器默认探测
      }
    } else {
      const currentBase = getApiBase();
      const inferredMode: ConnectionMode = isLocalApiBase(currentBase) ? 'local' : 'remote';
      let mode = inferredMode;
      try {
        const storedMode = localStorage.getItem(CONNECTION_MODE_STORAGE_KEY);
        if (storedMode === 'local' || storedMode === 'remote') {
          mode = storedMode;
        }
      } catch {
        // ignore
      }
      setConnActiveMode(mode);
      setConnDraftMode(mode);
      setConnActiveApiBase(currentBase);
      if (!isLocalApiBase(currentBase)) {
        setConnDraftRemoteUrl(currentBase);
      }
      setConnDraftLocalPort(String(inferLocalPortFromBase(currentBase)));
    }

    await refreshConnectionHealth(getApiBase());
  }, [refreshConnectionHealth, startConnBackendPolling, syncStoreFromConnHealth]);

  const fetchLlmModelsInternal = useCallback(
    async (options: {
      protocol: LlmProtocol;
      apiBase: string;
      apiKey: string;
      providerId: string;
      silent?: boolean;
      currentModel?: string;
    }) => {
      const targetBase = options.apiBase.trim();
      if (!targetBase) {
        if (!options.silent) {
          setLlmFetchResult({ success: false, message: '请先填写 API Base URL' });
        }
        return;
      }

      const seq = ++llmFetchSeqRef.current;
      setFetchingLlmModels(true);
      if (!options.silent) {
        setLlmFetchResult(null);
      }

      try {
        const res = await llmApi.fetchModels({
          protocol: options.protocol,
          api_base: targetBase,
          api_key: options.apiKey.trim(),
          kind: 'llm',
          provider_id: options.providerId,
        });
        if (seq !== llmFetchSeqRef.current) return;

        if (!res.data.success) {
          if (!options.silent) {
            setLlmFetchResult({
              success: false,
              message: res.data.error || '获取模型列表失败，若中转站禁用 /models 可切换「手动填写模型 ID」',
            });
          }
          return;
        }

        const fetched = Array.from(new Set((res.data.models || []).filter(Boolean)));
        if (fetched.length === 0) {
          setFetchedLlmModels([]);
          if (!options.silent) {
            setLlmFetchResult({
              success: false,
              message: '接口连通，但未返回可用对话模型，可切换「手动填写模型 ID」输入',
            });
          }
          return;
        }

        setFetchedLlmModels(fetched);
        setLlmModelFilter('');
        if (!options.silent) {
          setUseCustomModel(false);
          setCustomModel('');
          const activeModel = (options.currentModel ?? '').trim();
          if (!activeModel || !fetched.includes(activeModel)) {
            setModel(fetched[0]);
          }
        } else {
          // 首次后台自动拉取时保留已保存模型的回显，仅在尚未设置模型时默认选中首项
          setModel((prev) => (prev.trim() ? prev : fetched[0]));
        }
        setLlmFetchResult({
          success: true,
          message: options.silent
            ? `已自动获取 ${res.data.total ?? fetched.length} 个实时模型`
            : `已实时获取 ${res.data.total ?? fetched.length} 个模型`,
        });
      } catch (e: unknown) {
        if (seq !== llmFetchSeqRef.current) return;
        if (!options.silent) {
          setLlmFetchResult({
            success: false,
            message: getApiErrorMessage(e, '获取模型列表失败，若中转站禁用 /models 可切换手动填写模型 ID'),
          });
        }
      } finally {
        if (seq === llmFetchSeqRef.current) {
          setFetchingLlmModels(false);
        }
      }
    },
    [],
  );

  const fetchEmbeddingModelsInternal = useCallback(
    async (options: {
      apiBase: string;
      apiKey: string;
      providerId: string;
      silent?: boolean;
      currentModel?: string;
    }) => {
      const targetBase = options.apiBase.trim();
      if (!targetBase) {
        if (!options.silent) {
          setEmbFetchResult({ success: false, message: '请先填写 Embedding API Base URL' });
        }
        return;
      }

      const seq = ++embFetchSeqRef.current;
      setFetchingEmbModels(true);
      if (!options.silent) {
        setEmbFetchResult(null);
      }

      try {
        const res = await llmApi.fetchModels({
          protocol: 'openai',
          api_base: targetBase,
          api_key: options.apiKey.trim(),
          kind: 'embedding',
          provider_id: options.providerId,
        });
        if (seq !== embFetchSeqRef.current) return;

        if (!res.data.success) {
          if (!options.silent) {
            setEmbFetchResult({
              success: false,
              message: res.data.error || '获取 Embedding 模型列表失败，可切换「手动填写模型 ID」',
            });
          }
          return;
        }

        const fetched = Array.from(new Set((res.data.models || []).filter(Boolean)));
        if (fetched.length === 0) {
          setFetchedEmbModels([]);
          if (!options.silent) {
            setEmbFetchResult({
              success: false,
              message: '接口连通，但未返回可用向量模型，可切换「手动填写模型 ID」输入',
            });
          }
          return;
        }

        setFetchedEmbModels(fetched);
        setEmbModelFilter('');
        if (!options.silent) {
          setEmbUseCustomModel(false);
          const activeModel = (options.currentModel ?? '').trim();
          if (!activeModel || !fetched.includes(activeModel)) {
            setEmbModel(fetched[0]);
          }
        } else {
          setEmbModel((prev) => (prev.trim() ? prev : fetched[0]));
        }
        const count = res.data.total ?? fetched.length;
        setEmbFetchResult({
          success: true,
          message:
            res.data.filtered === false
              ? `未匹配常见向量关键词，已返回全部 ${count} 个模型`
              : options.silent
              ? `已自动获取 ${count} 个实时向量模型`
              : `已实时获取 ${count} 个模型`,
        });
      } catch (e: unknown) {
        if (seq !== embFetchSeqRef.current) return;
        if (!options.silent) {
          setEmbFetchResult({
            success: false,
            message: getApiErrorMessage(e, '获取 Embedding 模型列表失败'),
          });
        }
      } finally {
        if (seq === embFetchSeqRef.current) {
          setFetchingEmbModels(false);
        }
      }
    },
    [],
  );

  const loadData = useCallback(async (forceSync = false) => {
    try {
      const [providersRes, skillsRes, usageRes, agentsRes, embeddingRes] = await Promise.allSettled([
        llmApi.listProviders(),
        skillApi.list(),
        llmApi.getUsage(),
        llmApi.listAgentModels(),
        llmApi.getEmbeddingConfig(),
      ]);

      if (providersRes.status === 'fulfilled') {
        const loadedProtocols =
          providersRes.value.data.protocols && providersRes.value.data.protocols.length > 0
            ? providersRes.value.data.protocols
            : DEFAULT_LLM_PROTOCOLS;
        const loadedProviders =
          providersRes.value.data.providers && providersRes.value.data.providers.length > 0
            ? providersRes.value.data.providers.map((p) => ({
                ...p,
                protocol: normalizeLlmProtocol(p.protocol),
              }))
            : DEFAULT_LLM_PROVIDERS;
        const current = providersRes.value.data.current;

        setLlmProtocols(loadedProtocols);
        setProviders(loadedProviders);

        if (current) {
          const resolvedProtocol = normalizeLlmProtocol(current.protocol);
          const matchedId = detectLlmProviderId(loadedProviders, resolvedProtocol, current.api_base || '');
          const matchedProvider = loadedProviders.find((p) => p.id === matchedId);
          const protocolDefaultBase =
            loadedProtocols.find((p) => p.id === resolvedProtocol)?.default_base || '';
          const resolvedBase = current.api_base || matchedProvider?.api_base || protocolDefaultBase;

          setLlmHasApiKey(Boolean(current.has_api_key));
          setLlmApiKeyMasked(current.api_key_masked || '');
          savedLlmConfigRef.current = {
            protocol: resolvedProtocol,
            model: current.model || '',
            api_base: resolvedBase,
          };

          if (forceSync || !llmInitializedRef.current) {
            llmInitializedRef.current = true;
            setSelectedProviderId(matchedId);
            setLlmProtocol(resolvedProtocol);
            setApiBase(resolvedBase);
            setModel(current.model || '');
            setUseCustomModel(false);
            setCustomModel('');

            if (resolvedBase && (Boolean(current.has_api_key) || isLocalHostUrl(resolvedBase))) {
              void fetchLlmModelsInternal({
                protocol: resolvedProtocol,
                apiBase: resolvedBase,
                apiKey: '',
                providerId: matchedId,
                silent: true,
                currentModel: current.model || '',
              });
            }
          }
        } else if (forceSync || !llmInitializedRef.current) {
          llmInitializedRef.current = true;
        }
      }

      if (embeddingRes.status === 'fulfilled') {
        const embData = embeddingRes.value.data;
        const presets =
          embData.presets && embData.presets.length > 0
            ? embData.presets
            : DEFAULT_EMBEDDING_PRESETS;
        const matchedPresetId = detectEmbeddingPresetId(presets, embData.api_base || '');
        const matchedPreset = presets.find((p) => p.id === matchedPresetId);
        const resolvedEmbBase = embData.api_base || matchedPreset?.api_base || 'https://api.openai.com/v1';

        setEmbPresets(presets);
        setEmbHasApiKey(Boolean(embData.has_api_key));
        setEmbApiKeyMasked(embData.api_key_masked || '');
        savedEmbConfigRef.current = {
          model: embData.model || '',
          api_base: resolvedEmbBase,
        };

        if (forceSync || !embInitializedRef.current) {
          embInitializedRef.current = true;
          setSelectedEmbPresetId(matchedPresetId);
          setEmbApiBase(resolvedEmbBase);
          setEmbModel(embData.model || '');
          setEmbUseCustomModel(false);

          if (resolvedEmbBase && (Boolean(embData.has_api_key) || isLocalHostUrl(resolvedEmbBase))) {
            void fetchEmbeddingModelsInternal({
              apiBase: resolvedEmbBase,
              apiKey: '',
              providerId: matchedPresetId,
              silent: true,
              currentModel: embData.model || '',
            });
          }
        }
      }

      if (skillsRes.status === 'fulfilled') {
        setSkills(skillsRes.value.data.skills || []);
      }
      if (usageRes.status === 'fulfilled') {
        setTokenUsage(usageRes.value.data);
      }
      if (agentsRes.status === 'fulfilled') {
        const loadedAgents: AgentModel[] = agentsRes.value.data.agents || [];
        setAgents(loadedAgents);
        if (loadedAgents.length > 0) {
          setExpandedAgent((prev) => prev || loadedAgents[0].name);
        }
      }
    } catch (e) {
      console.error('加载配置失败', e);
    }
  }, [fetchLlmModelsInternal, fetchEmbeddingModelsInternal]);

  const loadRbacData = useCallback(async () => {
    setRbacLoading(true);
    try {
      const [rolesRes, permsRes, usersRes] = await Promise.allSettled([
        rbacApi.listRoles(),
        rbacApi.listPermissions(),
        rbacApi.listUsers(),
      ]);
      if (rolesRes.status === 'fulfilled') {
        setRbacRoles(rolesRes.value.data.roles || rolesRes.value.data || []);
      }
      if (permsRes.status === 'fulfilled') {
        let perms = (permsRes.value.data.permissions || permsRes.value.data || []) as RbacPermission[];
        if (!Array.isArray(perms)) {
          const flatPerms: RbacPermission[] = [];
          for (const [cat, items] of Object.entries(perms)) {
            if (Array.isArray(items)) {
              for (const p of items) {
                flatPerms.push({ ...p, category: p.category || cat });
              }
            }
          }
          perms = flatPerms;
        }
        setRbacPermissions(perms);
        const categories = new Set<string>(perms.map((p) => p.category));
        setExpandedCategories(categories);
      }
      if (usersRes.status === 'fulfilled') {
        setRbacUsers(usersRes.value.data.users || usersRes.value.data || []);
      }
    } catch (e) {
      console.error('加载RBAC数据失败', e);
    } finally {
      setRbacLoading(false);
    }
  }, []);

  useEffect(() => {
    const requested = resolveTabParam(searchParams.get('tab'), authRequired);
    if (requested) {
      setActiveTab(requested);
    }
  }, [searchParams, authRequired]);

  useEffect(() => {
    if (!authRequired && activeTab === 'rbac') {
      setActiveTab('agents');
    }
  }, [authRequired, activeTab]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (activeTab === 'rbac' && authRequired) {
      loadRbacData();
    }
  }, [activeTab, authRequired, loadRbacData]);

  useEffect(() => {
    if (activeTab === 'connection') {
      void loadConnectionState();
    }
    return () => {
      clearConnPollTimer();
    };
  }, [activeTab, loadConnectionState, clearConnPollTimer]);

  const handleSelectTab = (tab: SettingsTab) => {
    setActiveTab(tab);
    setSearchParams({ tab }, { replace: true });
  };

  const computeConnDraftTarget = (): { ok: true; base: string; port: number } | { ok: false; error: string } => {
    const port = Number(connDraftLocalPort);
    if (connDraftMode === 'local') {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, error: '请输入有效的本地端口号（1 - 65535）' };
      }
      return { ok: true, base: `http://127.0.0.1:${port}/api`, port };
    }

    const trimmedRemote = connDraftRemoteUrl.trim();
    if (!trimmedRemote) {
      return { ok: false, error: '请输入远程服务器地址（例如 http://192.168.1.100:8000）' };
    }
    const normalized = normalizeApiBase(trimmedRemote);
    try {
      new URL(normalized);
    } catch {
      return { ok: false, error: '服务器地址格式无效，请检查协议、IP/域名与端口' };
    }
    const safePort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 8000;
    return { ok: true, base: normalized, port: safePort };
  };

  const handleTestServerConnection = async () => {
    setConnFeedback(null);
    const target = computeConnDraftTarget();
    if (!target.ok) {
      setConnTestResult({ ok: false, message: target.error });
      return;
    }

    setConnTesting(true);
    setConnTestResult(null);
    const startedAt = performance.now();
    try {
      const data = await checkHealth(target.base);
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      const targetDbType = formatDbType(data.db_type);
      const targetAuthRequired =
        typeof data.auth_required === 'boolean'
          ? data.auth_required
          : (data.db_type || '').toLowerCase() !== 'sqlite';
      if (data.db_ready) {
        setConnTestResult({
          ok: true,
          message: `连接成功（${data.status || 'ok'}）`,
          dbType: targetDbType,
          authRequired: targetAuthRequired,
          latencyMs,
        });
      } else {
        setConnTestResult({
          ok: false,
          degraded: true,
          message: '服务已连通，但数据库尚未就绪',
          dbType: targetDbType,
          authRequired: targetAuthRequired,
          latencyMs,
        });
      }
    } catch (err: unknown) {
      setConnTestResult({
        ok: false,
        message: getApiErrorMessage(err, '连接失败，请确认目标服务已启动且网络可达'),
      });
    } finally {
      setConnTesting(false);
    }
  };

  const handleSaveServerConnection = async () => {
    setConnFeedback(null);
    const target = computeConnDraftTarget();
    if (!target.ok) {
      setConnFeedback({ type: 'error', text: target.error });
      return;
    }

    const prevBase = connActiveApiBase;
    setConnSaving(true);
    clearConnPollTimer();
    try {
      let applied: string;
      let savedMode: ConnectionMode = connDraftMode;

      if (window.electronAPI?.saveConfig) {
        const saved = await window.electronAPI.saveConfig({
          mode: connDraftMode,
          remoteApiUrl: connDraftRemoteUrl.trim(),
          localPort: target.port,
        });
        applied = setServerApiBase(saved.effectiveApiBase);
        savedMode = saved.mode;
        setConnActiveMode(saved.mode);
        setConnActiveApiBase(applied);
        setConnDraftRemoteUrl(saved.remoteApiUrl || '');
        setConnDraftLocalPort(String(saved.localPort));

        const status = saved.backendStatus || (await window.electronAPI.getBackendStatus());
        setConnBackendStatus(status);

        if (saved.mode === 'local' && status.state === 'starting') {
          if (applied !== prevBase) {
            logout();
          }
          setAuthRequired(false);
          setDbType('sqlite');
          setUser(DEFAULT_LOCAL_USER);
          setConnHealth(null);
          setConnHealthError(null);
          startConnBackendPolling(applied);
          setConnFeedback({ type: 'success', text: '已切换到本地单机模式，正在启动内置服务并免登录留在工作台...' });
          return;
        }
      } else {
        applied = setServerApiBase(target.base);
        try {
          localStorage.setItem(CONNECTION_MODE_STORAGE_KEY, connDraftMode);
        } catch {
          // ignore
        }
        setConnActiveMode(connDraftMode);
        setConnActiveApiBase(applied);
      }

      const baseChanged = applied !== prevBase;
      const healthData = await refreshConnectionHealth(applied);

      if (healthData) {
        const resolvedDbType = healthData.db_type || (isLocalApiBase(applied) ? 'sqlite' : 'postgresql');
        const nextAuthRequired =
          typeof healthData.auth_required === 'boolean'
            ? healthData.auth_required
            : resolvedDbType.toLowerCase() !== 'sqlite';

        if (nextAuthRequired) {
          if (baseChanged) {
            logout();
          }
          setAuthRequired(true);
          setDbType(resolvedDbType);
          const hasValidToken = !baseChanged && Boolean(useAppStore.getState().token);
          if (!hasValidToken) {
            navigate('/login', { replace: true });
            return;
          }
          setConnFeedback({ type: 'success', text: '远程团队服务端连接配置已保存并生效' });
        } else {
          if (baseChanged) {
            localStorage.removeItem('bidmaster_token');
            localStorage.removeItem('bidmaster_user');
            setToken(null);
            setCurrentProject(null);
            setProjects([]);
          }
          setAuthRequired(false);
          setDbType(resolvedDbType);
          if (!useAppStore.getState().user || baseChanged) {
            setUser(DEFAULT_LOCAL_USER);
            authApi
              .me()
              .then((res) => {
                if (!useAppStore.getState().authRequired && res.data?.id) {
                  setUser(res.data);
                }
              })
              .catch(() => undefined);
          }
          setConnFeedback({
            type: 'success',
            text: savedMode === 'local'
              ? '已切换到本地单机免登录模式，已自动保持在工作台'
              : '已连接到免登录服务端，配置已生效',
          });
          if (baseChanged) {
            void loadData(true);
          }
        }
      } else if (savedMode === 'remote') {
        if (baseChanged) {
          logout();
        }
        setAuthRequired(true);
        if (baseChanged || !useAppStore.getState().token) {
          navigate('/login?switch=1', { replace: true });
          return;
        }
        setConnFeedback({ type: 'error', text: '已保存远程地址，但目标服务暂时不可达，请检查网络或服务状态' });
      } else {
        if (baseChanged) {
          localStorage.removeItem('bidmaster_token');
          localStorage.removeItem('bidmaster_user');
          setToken(null);
          setCurrentProject(null);
          setProjects([]);
          setUser(DEFAULT_LOCAL_USER);
        }
        setAuthRequired(false);
        setConnFeedback({ type: 'error', text: '已切换到本地单机地址，但暂未检测到本地服务响应' });
      }
    } catch (err: unknown) {
      setConnFeedback({
        type: 'error',
        text: getApiErrorMessage(err, '保存连接配置失败'),
      });
    } finally {
      setConnSaving(false);
    }
  };

  const handleRestartLocalBackend = async () => {
    if (!window.electronAPI?.restartBackend) return;
    setConnRestarting(true);
    setConnFeedback(null);
    try {
      const status = await window.electronAPI.restartBackend();
      setConnBackendStatus(status);
      if (status.state === 'starting') {
        startConnBackendPolling(connActiveApiBase);
      } else if (
        status.health &&
        typeof status.health.auth_required === 'boolean' &&
        (status.state === 'running' || status.state === 'external')
      ) {
        setConnHealth(status.health);
        setConnHealthError(null);
        syncStoreFromConnHealth(status.health, connActiveApiBase);
      } else {
        await refreshConnectionHealth(connActiveApiBase);
      }
    } catch (err: unknown) {
      setConnHealthError(getApiErrorMessage(err, '重启本地服务失败'));
    } finally {
      setConnRestarting(false);
    }
  };

  const resolveEffectiveLlmModel = () => {
    if (useCustomModel) {
      return customModel.trim();
    }
    return model.trim();
  };

  const handleTestConnection = async () => {
    const effectiveModel = resolveEffectiveLlmModel();
    if (!effectiveModel) {
      setTestResult({ success: false, message: '请先获取并选择对话模型，或切换手动填写模型 ID' });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await llmApi.testConnection({
        protocol: llmProtocol,
        api_key: apiKey.trim(),
        api_base: apiBase.trim(),
        model: effectiveModel,
      });
      setTestResult({
        success: res.data.success,
        message: res.data.success ? '连接成功！' : (res.data.error || '连接失败'),
      });
    } catch (e: unknown) {
      setTestResult({
        success: false,
        message: getApiErrorMessage(e, '连接失败'),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveDefaultModel = async () => {
    const effectiveModel = resolveEffectiveLlmModel();
    if (!effectiveModel) {
      setTestResult({ success: false, message: '请先获取并选择对话模型，或切换手动填写模型 ID' });
      return;
    }
    setSavingDefault(true);
    setTestResult(null);
    try {
      const trimmedBase = apiBase.trim();
      const trimmedKey = apiKey.trim();
      const res = await llmApi.setDefaultModel({
        protocol: llmProtocol,
        model: effectiveModel,
        api_key: trimmedKey,
        api_base: trimmedBase,
      });
      if (res.data?.success === false) {
        setTestResult({ success: false, message: res.data.error || '保存失败' });
        return;
      }
      setModel(effectiveModel);
      savedLlmConfigRef.current = {
        protocol: llmProtocol,
        model: effectiveModel,
        api_base: trimmedBase,
      };
      if (trimmedKey) {
        setApiKey('');
      }
      let nextHasKey = llmHasApiKey || Boolean(trimmedKey);
      try {
        const refreshed = await llmApi.listProviders();
        if (refreshed.data.current) {
          nextHasKey = Boolean(refreshed.data.current.has_api_key);
          setLlmHasApiKey(nextHasKey);
          setLlmApiKeyMasked(refreshed.data.current.api_key_masked || '');
        }
      } catch {
        // 忽略次要刷新异常
      }
      setTestResult({ success: true, message: '默认模型与接口协议配置已保存并立即生效' });
      if (fetchedLlmModels.length === 0 && trimmedBase && (nextHasKey || isLocalHostUrl(trimmedBase))) {
        void fetchLlmModelsInternal({
          protocol: llmProtocol,
          apiBase: trimmedBase,
          apiKey: '',
          providerId: selectedProviderId,
          silent: true,
          currentModel: effectiveModel,
        });
      }
    } catch (e: unknown) {
      setTestResult({ success: false, message: getApiErrorMessage(e, '保存失败') });
    } finally {
      setSavingDefault(false);
    }
  };

  const handleFetchLlmModels = async () => {
    await fetchLlmModelsInternal({
      protocol: llmProtocol,
      apiBase,
      apiKey,
      providerId: selectedProviderId,
      silent: false,
      currentModel: resolveEffectiveLlmModel(),
    });
  };

  const handleLlmProtocolChange = (nextProtocol: LlmProtocol) => {
    const familyChanged = isOpenAiFamilyProtocol(llmProtocol) !== isOpenAiFamilyProtocol(nextProtocol);
    setLlmProtocol(nextProtocol);
    setLlmFetchResult(null);
    setTestResult(null);
    if (familyChanged) {
      setFetchedLlmModels([]);
      setLlmModelFilter('');
    }
  };

  const handleSelectEmbeddingPreset = (presetId: string) => {
    const preset = embPresets.find((p) => p.id === presetId);
    if (!preset) return;
    const nextBase = preset.api_base || '';
    const changed = presetId !== selectedEmbPresetId || nextBase !== embApiBase;

    setSelectedEmbPresetId(presetId);
    setEmbApiBase(nextBase);
    setEmbModelFilter('');
    setEmbFetchResult(null);
    setEmbTestResult(null);
    setEmbUseCustomModel(false);

    if (changed) {
      setFetchedEmbModels([]);
      const saved = savedEmbConfigRef.current;
      const matchesSaved =
        Boolean(saved?.model) &&
        getHostnameSafe(saved?.api_base || '') !== '' &&
        getHostnameSafe(saved?.api_base || '') === getHostnameSafe(nextBase);
      if (matchesSaved && saved) {
        setEmbModel(saved.model);
      } else {
        setEmbModel('');
      }
      if (nextBase && isLocalHostUrl(nextBase)) {
        void fetchEmbeddingModelsInternal({
          apiBase: nextBase,
          apiKey: '',
          providerId: presetId,
          silent: true,
          currentModel: matchesSaved && saved ? saved.model : '',
        });
      }
    }
  };

  const handleFetchEmbeddingModels = async () => {
    await fetchEmbeddingModelsInternal({
      apiBase: embApiBase,
      apiKey: embApiKey,
      providerId: selectedEmbPresetId,
      silent: false,
      currentModel: embModel,
    });
  };

  const handleTestEmbedding = async () => {
    if (!embModel.trim()) {
      setEmbTestResult({ success: false, message: '请先获取并选择 Embedding 模型，或手动填写模型 ID' });
      return;
    }
    setTestingEmb(true);
    setEmbTestResult(null);
    try {
      const res = await llmApi.testEmbedding({
        mode: 'api',
        protocol: 'openai',
        model: embModel.trim(),
        api_base: embApiBase.trim(),
        api_key: embApiKey.trim(),
      });
      if (res.data.success) {
        const msg =
          res.data.dimension !== undefined
            ? `连接成功，向量维度: ${res.data.dimension}`
            : (res.data.message || '向量化测试成功');
        setEmbTestResult({ success: true, message: msg });
      } else {
        setEmbTestResult({ success: false, message: res.data.error || '向量化测试失败' });
      }
    } catch (e: unknown) {
      setEmbTestResult({ success: false, message: getApiErrorMessage(e, '向量化测试失败') });
    } finally {
      setTestingEmb(false);
    }
  };

  const handleSaveEmbeddingConfig = async () => {
    if (!embModel.trim()) {
      setEmbTestResult({ success: false, message: '请先获取并选择 Embedding 模型，或手动填写模型 ID' });
      return;
    }
    setSavingEmb(true);
    setEmbTestResult(null);
    try {
      const trimmedBase = embApiBase.trim();
      const trimmedKey = embApiKey.trim();
      const trimmedModel = embModel.trim();
      const res = await llmApi.saveEmbeddingConfig({
        mode: 'api',
        protocol: 'openai',
        model: trimmedModel,
        api_base: trimmedBase,
        api_key: trimmedKey,
      });
      if (!res.data.success) {
        setEmbTestResult({ success: false, message: res.data.error || '保存 Embedding 配置失败' });
        return;
      }
      savedEmbConfigRef.current = {
        model: trimmedModel,
        api_base: trimmedBase,
      };
      let nextHasKey = Boolean(res.data.has_api_key);
      setEmbHasApiKey(nextHasKey);
      if (trimmedKey) {
        setEmbApiKey('');
      }
      try {
        const refreshed = await llmApi.getEmbeddingConfig();
        nextHasKey = Boolean(refreshed.data.has_api_key);
        setEmbHasApiKey(nextHasKey);
        setEmbApiKeyMasked(refreshed.data.api_key_masked || '');
      } catch {
        // 忽略次要刷新异常
      }
      setEmbTestResult({ success: true, message: 'Embedding 配置已保存并立即生效' });
      if (
        fetchedEmbModels.length === 0 &&
        trimmedBase &&
        (nextHasKey || isLocalHostUrl(trimmedBase))
      ) {
        void fetchEmbeddingModelsInternal({
          apiBase: trimmedBase,
          apiKey: '',
          providerId: selectedEmbPresetId,
          silent: true,
          currentModel: trimmedModel,
        });
      }
    } catch (e: unknown) {
      setEmbTestResult({ success: false, message: getApiErrorMessage(e, '保存 Embedding 配置失败') });
    } finally {
      setSavingEmb(false);
    }
  };

  const handleAgentChange = (name: string, field: string, value: unknown) => {
    setAgents(prev => prev.map(a => a.name === name ? { ...a, [field]: value } : a));
  };

  const handleSaveAgent = async (agent: AgentModel) => {
    setAgentsSaving(agent.name);
    setAgentsMessage(null);
    try {
      await llmApi.updateAgentModel(agent.name, {
        name: agent.name,
        display_name: agent.display_name,
        description: agent.description,
        model: agent.model,
        temperature: agent.temperature,
        max_tokens: agent.max_tokens,
        enabled: agent.enabled,
      });
      setAgentsMessage({ type: 'success', text: `${agent.display_name} 配置已保存` });
    } catch (e: unknown) {
      setAgentsMessage({ type: 'error', text: getApiErrorMessage(e, '保存失败') });
    } finally {
      setAgentsSaving('');
    }
  };

  const handleResetAgents = async () => {
    setAgentsLoading(true);
    setAgentsMessage(null);
    try {
      await llmApi.resetAgentModels();
      const res = await llmApi.listAgentModels();
      setAgents(res.data.agents || []);
      setAgentsMessage({ type: 'success', text: '已重置所有Agent配置为默认值' });
    } catch (e: unknown) {
      setAgentsMessage({ type: 'error', text: getApiErrorMessage(e, '重置失败') });
    } finally {
      setAgentsLoading(false);
    }
  };

  const [agentCustomModel, setAgentCustomModel] = useState('');
  const [agentUseCustom, setAgentUseCustom] = useState<string>('');

  const handleProviderChange = (providerId: string) => {
    const provider = providers.find((p) => p.id === providerId);
    const nextProtocol = normalizeLlmProtocol(provider?.protocol);
    const nextBase = provider?.api_base ?? '';
    const changed = providerId !== selectedProviderId || nextProtocol !== llmProtocol || nextBase !== apiBase;

    setSelectedProviderId(providerId);
    setLlmProtocol(nextProtocol);
    setApiBase(nextBase);
    setLlmModelFilter('');
    setLlmFetchResult(null);
    setTestResult(null);
    setUseCustomModel(false);
    setCustomModel('');

    if (changed) {
      setFetchedLlmModels([]);
      const saved = savedLlmConfigRef.current;
      const matchesSaved =
        Boolean(saved?.model) &&
        saved?.protocol === nextProtocol &&
        getHostnameSafe(saved?.api_base || '') !== '' &&
        getHostnameSafe(saved?.api_base || '') === getHostnameSafe(nextBase);
      if (matchesSaved && saved) {
        setModel(saved.model);
      } else {
        setModel('');
      }
      if (nextBase && isLocalHostUrl(nextBase)) {
        void fetchLlmModelsInternal({
          protocol: nextProtocol,
          apiBase: nextBase,
          apiKey: '',
          providerId,
          silent: true,
          currentModel: matchesSaved && saved ? saved.model : '',
        });
      }
    }
  };

  const handlePresetModelChange = (modelValue: string) => {
    setModel(modelValue);
    setUseCustomModel(false);
  };

  const handleCustomModelConfirm = () => {
    const trimmed = customModel.trim();
    if (trimmed) {
      setModel(trimmed);
    }
  };

  const handleCreateRole = async () => {
    if (!newRoleName || !newRoleDisplayName) return;
    try {
      await rbacApi.createRole({ name: newRoleName, display_name: newRoleDisplayName, description: newRoleDescription });
      setShowCreateRoleDialog(false);
      setNewRoleName('');
      setNewRoleDisplayName('');
      setNewRoleDescription('');
      setRbacMessage({ type: 'success', text: '角色创建成功' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '创建角色失败' });
    }
  };

  const handleUpdateRole = async (role: RbacRole) => {
    try {
      await rbacApi.updateRole(role.id, { display_name: role.display_name, description: role.description });
      setRbacMessage({ type: 'success', text: '角色更新成功' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '更新角色失败' });
    }
  };

  const handleDeleteRole = async (roleId: string) => {
    try {
      await rbacApi.deleteRole(roleId);
      setSelectedRoleId('');
      setRbacMessage({ type: 'success', text: '角色已删除' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '删除角色失败' });
    }
  };

  const handleTogglePermission = async (roleId: string, permissionId: string, currentlyAssigned: boolean) => {
    try {
      if (currentlyAssigned) {
        await rbacApi.removePermission(roleId, permissionId);
      } else {
        const role = rbacRoles.find(r => r.id === roleId);
        const currentPermIds = (role?.permissions || []).map(p => p.id);
        const newPermIds = currentlyAssigned
          ? currentPermIds.filter(id => id !== permissionId)
          : [...currentPermIds, permissionId];
        await rbacApi.assignPermissions(roleId, newPermIds);
      }
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '权限操作失败' });
    }
  };

  const handleCreateUser = async () => {
    if (!newUserEmail || !newUserName || !newUserPassword) return;
    try {
      await rbacApi.createUser({ email: newUserEmail, name: newUserName, password: newUserPassword });
      setShowCreateUserDialog(false);
      setNewUserName('');
      setNewUserEmail('');
      setNewUserPassword('');
      setRbacMessage({ type: 'success', text: '用户创建成功' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '创建用户失败' });
    }
  };

  const handleUpdateUser = async () => {
    if (!editingUserId) return;
    try {
      await rbacApi.updateUser(editingUserId, { name: editUserName, email: editUserEmail });
      setEditingUserId('');
      setRbacMessage({ type: 'success', text: '用户更新成功' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '更新用户失败' });
    }
  };

  const handleDeleteUser = async (userId: string) => {
    try {
      await rbacApi.deleteUser(userId);
      setDeleteConfirmId('');
      setRbacMessage({ type: 'success', text: '用户已删除' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '删除用户失败' });
    }
  };

  const handleRemoveRoleFromUser = async (userId: string, roleId: string) => {
    try {
      await rbacApi.removeRole(userId, roleId);
      setRbacMessage({ type: 'success', text: '已移除用户角色' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '移除角色失败' });
    }
  };

  const handleInitRbac = async () => {
    try {
      await rbacApi.initRbac();
      setRbacMessage({ type: 'success', text: 'RBAC初始化成功' });
      loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: e instanceof Error ? e.message : '初始化失败' });
    }
  };

  const toggleCategory = (category: string) => {
    setExpandedCategories(prev => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  };

  const permissionsByCategory = rbacPermissions.reduce<Record<string, RbacPermission[]>>((acc, perm) => {
    if (!acc[perm.category]) acc[perm.category] = [];
    acc[perm.category].push(perm);
    return acc;
  }, {});

  const selectedRole = rbacRoles.find(r => r.id === selectedRoleId);
  const selectedRolePermissionIds = new Set((selectedRole?.permissions || []).map(p => p.id));

  const renderLLMTab = () => {
    const activeProtocolInfo = llmProtocols.find((p) => p.id === llmProtocol) || DEFAULT_LLM_PROTOCOLS[0];
    const activeProtocolBadge = LLM_PROTOCOL_BADGE[llmProtocol];
    const llmKeyword = llmModelFilter.trim().toLowerCase();
    const filteredLlmModels = llmKeyword
      ? fetchedLlmModels.filter((m) => m.toLowerCase().includes(llmKeyword))
      : fetchedLlmModels;
    const currentModelInOptions = Boolean(model) && filteredLlmModels.includes(model);
    const llmIsLocalApi = isLocalHostUrl(apiBase);
    const isSameSavedLlmHost =
      Boolean(savedLlmConfigRef.current?.api_base) &&
      getHostnameSafe(savedLlmConfigRef.current?.api_base || '') === getHostnameSafe(apiBase);

    const embKeyword = embModelFilter.trim().toLowerCase();
    const filteredEmbModels = embKeyword
      ? fetchedEmbModels.filter((m) => m.toLowerCase().includes(embKeyword))
      : fetchedEmbModels;
    const currentEmbModelInOptions = Boolean(embModel) && filteredEmbModels.includes(embModel);
    const embIsLocalApi = isLocalHostUrl(embApiBase);
    const isSameSavedEmbHost =
      Boolean(savedEmbConfigRef.current?.api_base) &&
      getHostnameSafe(savedEmbConfigRef.current?.api_base || '') === getHostnameSafe(embApiBase);

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
        {/* 一、默认对话大模型（LLM）配置 */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px', alignItems: 'start' }}>
          <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '16px', gap: '12px' }}>
              <div>
                <h3 style={{ fontSize: '16px', fontWeight: 600 }}>默认对话大模型（LLM）配置</h3>
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                  用于招标解读、大纲生成、正文撰写与合规审查等全流程 AI 推理
                </p>
              </div>
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: activeProtocolBadge.bg,
                  color: activeProtocolBadge.color,
                  border: `1px solid ${activeProtocolBadge.border}`,
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                }}
              >
                {activeProtocolBadge.label}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div>
                <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
                  接口协议（Protocol）
                </label>
                <select
                  value={llmProtocol}
                  onChange={(e) => handleLlmProtocolChange(normalizeLlmProtocol(e.target.value))}
                  style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
                >
                  {llmProtocols.map((proto) => (
                    <option key={proto.id} value={proto.id}>
                      {proto.name}
                    </option>
                  ))}
                </select>
                <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                  支持在任意官方接口或第三方中转站下自由切换协议；点击右侧卡片可快速填入常用端点预设
                </div>
              </div>

              <div>
                <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
                  API Base URL
                </label>
                <input
                  type="text"
                  value={apiBase}
                  onChange={(e) => setApiBase(e.target.value)}
                  placeholder={activeProtocolInfo.default_base || 'https://api.openai.com/v1'}
                  style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px' }}>
                  <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>API Key</label>
                  {llmHasApiKey && isSameSavedLlmHost && (
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#ecfdf5',
                        color: '#047857',
                        fontWeight: 500,
                      }}
                    >
                      已配置 {llmApiKeyMasked ? `(${llmApiKeyMasked})` : ''}
                    </span>
                  )}
                  {llmHasApiKey && !isSameSavedLlmHost && !llmIsLocalApi && (
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#fffbeb',
                        color: '#b45309',
                        fontWeight: 500,
                      }}
                    >
                      已切换新端点，请填写对应 API Key
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={
                    llmIsLocalApi
                      ? '本机 Ollama 服务通常无需填写 API Key'
                      : llmHasApiKey && isSameSavedLlmHost
                      ? `已保存 (${llmApiKeyMasked || '******'})，留空则沿用已保存密钥`
                      : llmProtocol === 'anthropic'
                      ? 'sk-ant-...'
                      : 'sk-...'
                  }
                  style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>对话模型</label>
                    {fetchedLlmModels.length > 0 && (
                      <span
                        style={{
                          fontSize: '11px',
                          padding: '1px 7px',
                          borderRadius: '999px',
                          background: '#eff6ff',
                          color: '#1d4ed8',
                          fontWeight: 500,
                        }}
                      >
                        实时 {fetchedLlmModels.length} 个
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (useCustomModel) {
                        setUseCustomModel(false);
                      } else {
                        setUseCustomModel(true);
                        setCustomModel(model);
                      }
                    }}
                    style={{ fontSize: '12px', color: 'var(--color-primary)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                  >
                    {useCustomModel ? '返回下拉选择' : '手动填写模型 ID'}
                  </button>
                </div>

                {!useCustomModel && fetchedLlmModels.length > 5 && (
                  <div style={{ position: 'relative', marginBottom: '6px' }}>
                    <Search
                      size={13}
                      color="#94a3b8"
                      style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
                    />
                    <input
                      type="text"
                      value={llmModelFilter}
                      onChange={(e) => setLlmModelFilter(e.target.value)}
                      placeholder={`按关键词筛选模型（共 ${fetchedLlmModels.length} 个，匹配 ${filteredLlmModels.length} 个）`}
                      style={{
                        width: '100%',
                        padding: '6px 10px 6px 30px',
                        border: '1px solid var(--color-border)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        background: '#f8fafc',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>
                )}

                <div style={{ display: 'flex', gap: '8px', alignItems: 'stretch' }}>
                  {useCustomModel ? (
                    <input
                      type="text"
                      value={customModel}
                      onChange={(e) => {
                        const val = e.target.value;
                        setCustomModel(val);
                        setModel(val.trim());
                      }}
                      onKeyDown={(e) => e.key === 'Enter' && handleCustomModelConfirm()}
                      placeholder="输入该端点支持的完整模型 ID（中转站禁 /models 时兜底）"
                      style={{ flex: 1, minWidth: 0, padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                    />
                  ) : (
                    <select
                      value={model}
                      onChange={(e) => handlePresetModelChange(e.target.value)}
                      style={{ flex: 1, minWidth: 0, padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
                    >
                      {!currentModelInOptions && model && (
                        <option value={model}>{model}（当前已保存）</option>
                      )}
                      {fetchedLlmModels.length === 0 && !model && (
                        <option value="">
                          {llmIsLocalApi
                            ? '请点击右侧“获取模型列表”拉取本机模型'
                            : '请填写 API Key 后点击右侧“获取模型列表”'}
                        </option>
                      )}
                      {fetchedLlmModels.length > 0 && filteredLlmModels.length === 0 && (
                        <option value="" disabled>
                          无匹配“{llmModelFilter}”的模型
                        </option>
                      )}
                      {filteredLlmModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleFetchLlmModels()}
                    disabled={fetchingLlmModels}
                    style={{
                      padding: '8px 14px',
                      background: fetchingLlmModels ? '#93c5fd' : '#2563eb',
                      color: 'white',
                      border: 'none',
                      borderRadius: '6px',
                      cursor: fetchingLlmModels ? 'not-allowed' : 'pointer',
                      fontSize: '13px',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    <RefreshCw size={14} style={fetchingLlmModels ? { animation: 'spin 1s linear infinite' } : undefined} />
                    {fetchingLlmModels ? '获取中...' : '获取模型列表'}
                  </button>
                </div>

                {llmFetchResult && (
                  <div
                    style={{
                      marginTop: '8px',
                      padding: '7px 10px',
                      borderRadius: '6px',
                      fontSize: '12px',
                      background: llmFetchResult.success ? '#eff6ff' : '#fef2f2',
                      border: `1px solid ${llmFetchResult.success ? '#bfdbfe' : '#fecaca'}`,
                      color: llmFetchResult.success ? '#1e40af' : '#b91c1c',
                    }}
                  >
                    {llmFetchResult.message}
                  </div>
                )}

                <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '6px' }}>
                  当前模型:{' '}
                  <code style={{ background: '#f1f5f9', padding: '1px 5px', borderRadius: '3px', color: '#334155' }}>
                    {model || '未选择'}
                  </code>
                  {' · '}协议:{' '}
                  <code style={{ background: '#f1f5f9', padding: '1px 5px', borderRadius: '3px', color: '#334155' }}>
                    {llmProtocol}
                  </code>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => void handleTestConnection()}
                  disabled={testing}
                  style={{ flex: 1, padding: '10px 12px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: testing ? 'not-allowed' : 'pointer', fontSize: '13px', fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
                >
                  {testing ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : null}
                  {testing ? '测试中...' : '测试连接'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveDefaultModel()}
                  disabled={savingDefault}
                  style={{ flex: 1, padding: '10px 12px', background: '#059669', color: 'white', border: 'none', borderRadius: '6px', cursor: savingDefault ? 'not-allowed' : 'pointer', fontSize: '13px', fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
                >
                  {savingDefault ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={14} />}
                  {savingDefault ? '保存中...' : '保存为默认'}
                </button>
              </div>
            </div>

            {testResult && (
              <div style={{
                marginTop: '16px',
                padding: '12px',
                borderRadius: '8px',
                background: testResult.success ? '#ecfdf5' : '#fef2f2',
                border: `1px solid ${testResult.success ? '#bbf7d0' : '#fecaca'}`,
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}>
                {testResult.success ? <CheckCircle2 size={18} color="#059669" /> : <XCircle size={18} color="#dc2626" />}
                <span style={{ fontSize: '13px', color: testResult.success ? '#059669' : '#dc2626' }}>{testResult.message}</span>
              </div>
            )}

            {tokenUsage && (
              <div style={{ marginTop: '16px', padding: '12px', background: '#f8fafc', borderRadius: '8px' }}>
                <h4 style={{ fontSize: '13px', fontWeight: 600, marginBottom: '8px' }}>Token 使用统计</h4>
                <pre style={{ fontSize: '12px', margin: 0, overflow: 'auto' }}>{JSON.stringify(tokenUsage, null, 2)}</pre>
              </div>
            )}
          </div>

          <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '4px' }}>快捷端点与协议预设</h3>
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '14px' }}>
              点击卡片自动填入接口协议与默认 Base URL，模型列表统一通过左侧实时拉取
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '560px', overflowY: 'auto', paddingRight: '2px' }}>
              {providers.map((p) => {
                const proto = normalizeLlmProtocol(p.protocol);
                const badge = LLM_PROTOCOL_BADGE[proto];
                const isSelected = p.id === selectedProviderId;
                return (
                  <div
                    key={p.id}
                    onClick={() => handleProviderChange(p.id)}
                    style={{
                      padding: '12px 14px',
                      border: `1px solid ${isSelected ? 'var(--color-primary)' : 'var(--color-border)'}`,
                      borderRadius: '8px',
                      background: isSelected ? '#eff6ff' : 'white',
                      cursor: 'pointer',
                      transition: 'all 0.2s',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>{p.name}</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                        <span
                          style={{
                            fontSize: '10px',
                            padding: '1px 7px',
                            borderRadius: '999px',
                            background: badge.bg,
                            color: badge.color,
                            border: `1px solid ${badge.border}`,
                            fontWeight: 600,
                          }}
                        >
                          {badge.label}
                        </span>
                        {isSelected && (
                          <span style={{ fontSize: '11px', color: 'var(--color-primary)', background: '#dbeafe', padding: '1px 8px', borderRadius: '10px', fontWeight: 500 }}>
                            当前
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '5px', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace' }}>
                      {p.api_base || '支持任意自定义中转站 / 聚合网关地址（可自由切换协议）'}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* 二、Embedding 向量模型配置（知识库专用） */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px', alignItems: 'start' }}>
          <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '16px', gap: '12px' }}>
              <div>
                <h3 style={{ fontSize: '16px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Database size={18} color="#059669" />
                  Embedding 向量模型配置（知识库专用）
                </h3>
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                  用于企业知识库文档向量化入库与 RAG 检索召回，支持 OpenAI 兼容在线 API 与本机 Ollama 服务
                </p>
              </div>
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  border: '1px solid #bfdbfe',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                }}
              >
                OpenAI 兼容 API
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div>
                <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
                  Embedding API Base URL
                </label>
                <input
                  type="text"
                  value={embApiBase}
                  onChange={(e) => setEmbApiBase(e.target.value)}
                  placeholder="https://api.openai.com/v1"
                  style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px' }}>
                  <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>Embedding API Key</label>
                  {embHasApiKey && isSameSavedEmbHost && (
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#ecfdf5',
                        color: '#047857',
                        fontWeight: 500,
                      }}
                    >
                      已配置 {embApiKeyMasked ? `(${embApiKeyMasked})` : ''}
                    </span>
                  )}
                  {embHasApiKey && !isSameSavedEmbHost && !embIsLocalApi && (
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#fffbeb',
                        color: '#b45309',
                        fontWeight: 500,
                      }}
                    >
                      已切换新端点，请填写对应 API Key
                    </span>
                  )}
                </div>
                <input
                  type="password"
                  value={embApiKey}
                  onChange={(e) => setEmbApiKey(e.target.value)}
                  placeholder={
                    embIsLocalApi
                      ? '本机 Ollama 服务通常无需填写 API Key'
                      : embHasApiKey && isSameSavedEmbHost
                      ? `已保存 (${embApiKeyMasked || '******'})，留空则沿用已保存密钥`
                      : 'sk-...'
                  }
                  style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                />
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>Embedding 模型</label>
                    {fetchedEmbModels.length > 0 && (
                      <span
                        style={{
                          fontSize: '11px',
                          padding: '1px 7px',
                          borderRadius: '999px',
                          background: '#ecfdf5',
                          color: '#047857',
                          fontWeight: 500,
                        }}
                      >
                        实时 {fetchedEmbModels.length} 个
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setEmbUseCustomModel((prev) => !prev)}
                    style={{ fontSize: '12px', color: 'var(--color-primary)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                  >
                    {embUseCustomModel ? '返回下拉选择' : '手动填写模型 ID'}
                  </button>
                </div>

                {!embUseCustomModel && fetchedEmbModels.length > 5 && (
                  <div style={{ position: 'relative', marginBottom: '6px' }}>
                    <Search
                      size={13}
                      color="#94a3b8"
                      style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
                    />
                    <input
                      type="text"
                      value={embModelFilter}
                      onChange={(e) => setEmbModelFilter(e.target.value)}
                      placeholder={`按关键词筛选向量模型（共 ${fetchedEmbModels.length} 个，匹配 ${filteredEmbModels.length} 个）`}
                      style={{
                        width: '100%',
                        padding: '6px 10px 6px 30px',
                        border: '1px solid var(--color-border)',
                        borderRadius: '6px',
                        fontSize: '12px',
                        background: '#f8fafc',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>
                )}

                <div style={{ display: 'flex', gap: '8px', alignItems: 'stretch' }}>
                  {embUseCustomModel ? (
                    <input
                      type="text"
                      value={embModel}
                      onChange={(e) => setEmbModel(e.target.value)}
                      placeholder="输入端点支持的 Embedding 模型 ID"
                      style={{ flex: 1, minWidth: 0, padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                    />
                  ) : (
                    <select
                      value={embModel}
                      onChange={(e) => setEmbModel(e.target.value)}
                      style={{ flex: 1, minWidth: 0, padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
                    >
                      {!currentEmbModelInOptions && embModel && (
                        <option value={embModel}>{embModel}（当前已保存）</option>
                      )}
                      {fetchedEmbModels.length === 0 && !embModel && (
                        <option value="">
                          {embIsLocalApi
                            ? '请点击右侧“获取模型列表”拉取本机模型'
                            : '请填写 API Key 后点击右侧“获取模型列表”'}
                        </option>
                      )}
                      {fetchedEmbModels.length > 0 && filteredEmbModels.length === 0 && (
                        <option value="" disabled>
                          无匹配“{embModelFilter}”的模型
                        </option>
                      )}
                      {filteredEmbModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleFetchEmbeddingModels()}
                    disabled={fetchingEmbModels}
                    style={{
                      padding: '8px 14px',
                      background: fetchingEmbModels ? '#6ee7b7' : '#059669',
                      color: 'white',
                      border: 'none',
                      borderRadius: '6px',
                      cursor: fetchingEmbModels ? 'not-allowed' : 'pointer',
                      fontSize: '13px',
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    <RefreshCw size={14} style={fetchingEmbModels ? { animation: 'spin 1s linear infinite' } : undefined} />
                    {fetchingEmbModels ? '获取中...' : '获取模型列表'}
                  </button>
                </div>

                {embFetchResult && (
                  <div
                    style={{
                      marginTop: '8px',
                      padding: '7px 10px',
                      borderRadius: '6px',
                      fontSize: '12px',
                      background: embFetchResult.success ? '#ecfdf5' : '#fef2f2',
                      border: `1px solid ${embFetchResult.success ? '#a7f3d0' : '#fecaca'}`,
                      color: embFetchResult.success ? '#065f46' : '#b91c1c',
                    }}
                  >
                    {embFetchResult.message}
                  </div>
                )}

                <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '6px' }}>
                  当前向量模型:{' '}
                  <code style={{ background: '#f1f5f9', padding: '1px 5px', borderRadius: '3px', color: '#334155' }}>
                    {embModel || '未设置'}
                  </code>
                </div>
              </div>

              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => void handleTestEmbedding()}
                  disabled={testingEmb}
                  style={{ flex: 1, padding: '10px 12px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: testingEmb ? 'not-allowed' : 'pointer', fontSize: '13px', fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
                >
                  {testingEmb ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : null}
                  {testingEmb ? '测试中...' : '测试向量化'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveEmbeddingConfig()}
                  disabled={savingEmb}
                  style={{ flex: 1, padding: '10px 12px', background: '#059669', color: 'white', border: 'none', borderRadius: '6px', cursor: savingEmb ? 'not-allowed' : 'pointer', fontSize: '13px', fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}
                >
                  {savingEmb ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={14} />}
                  {savingEmb ? '保存中...' : '保存 Embedding 配置'}
                </button>
              </div>
            </div>

            {embTestResult && (
              <div
                style={{
                  marginTop: '16px',
                  padding: '12px',
                  borderRadius: '8px',
                  background: embTestResult.success ? '#ecfdf5' : '#fef2f2',
                  border: `1px solid ${embTestResult.success ? '#bbf7d0' : '#fecaca'}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                {embTestResult.success ? <CheckCircle2 size={18} color="#059669" /> : <XCircle size={18} color="#dc2626" />}
                <span style={{ fontSize: '13px', color: embTestResult.success ? '#059669' : '#dc2626' }}>
                  {embTestResult.message}
                </span>
              </div>
            )}
          </div>

          <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px', gap: '8px' }}>
              <h3 style={{ fontSize: '16px', fontWeight: 600 }}>Embedding 快捷端点预设</h3>
              <button
                type="button"
                onClick={() => navigate('/knowledge')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  padding: '5px 10px',
                  borderRadius: '6px',
                  border: '1px solid #a7f3d0',
                  background: '#ecfdf5',
                  color: '#047857',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                <BookOpen size={13} />
                前往企业知识库
                <ArrowRight size={12} />
              </button>
            </div>
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '14px' }}>
              点击卡片自动填入 Embedding 端点地址，模型列表统一通过实时拉取获取
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {embPresets.map((preset) => {
                const isSelected = preset.id === selectedEmbPresetId;
                return (
                  <div
                    key={preset.id}
                    onClick={() => handleSelectEmbeddingPreset(preset.id)}
                    style={{
                      padding: '12px 14px',
                      border: `1px solid ${isSelected ? '#059669' : 'var(--color-border)'}`,
                      borderRadius: '8px',
                      background: isSelected ? '#ecfdf5' : 'white',
                      cursor: 'pointer',
                      transition: 'all 0.2s',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>{preset.name}</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                        <span
                          style={{
                            fontSize: '10px',
                            padding: '1px 7px',
                            borderRadius: '999px',
                            background: '#eff6ff',
                            color: '#1d4ed8',
                            border: '1px solid #bfdbfe',
                            fontWeight: 600,
                          }}
                        >
                          OpenAI API
                        </span>
                        {isSelected && (
                          <span style={{ fontSize: '11px', color: '#047857', background: '#a7f3d0', padding: '1px 8px', borderRadius: '10px', fontWeight: 500 }}>
                            当前
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '5px', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace' }}>
                      {preset.api_base || '留空，支持任意自定义 Embedding 网关地址'}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderAgentsTab = () => (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
        <div>
          <h3 style={{ fontSize: '16px', fontWeight: 600 }}>多智能体模型配置</h3>
          <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>为不同的Agent配置不同的模型，优化各环节效果（支持使用「模型配置」中最新拉取的模型或手动输入任意模型名）</p>
        </div>
        <button
          onClick={handleResetAgents}
          disabled={agentsLoading}
          style={{ padding: '6px 14px', background: '#fffbeb', color: '#d97706', border: '1px solid #fde68a', borderRadius: '6px', cursor: 'pointer', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}
        >
          <RotateCcw size={13} /> 重置全部
        </button>
      </div>

      {agentsMessage && (
        <div style={{
          marginBottom: '12px',
          padding: '8px 12px',
          borderRadius: '6px',
          fontSize: '13px',
          background: agentsMessage.type === 'success' ? '#ecfdf5' : '#fef2f2',
          color: agentsMessage.type === 'success' ? '#059669' : '#dc2626',
        }}>
          {agentsMessage.text}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '280px 1fr', gap: '20px' }}>
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '16px', border: '1px solid var(--color-border)' }}>
          <h4 style={{ fontSize: '13px', fontWeight: 600, marginBottom: '10px', color: 'var(--color-text-secondary)' }}>Agent 列表</h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {agents.map(agent => (
              <div
                key={agent.name}
                onClick={() => setExpandedAgent(agent.name)}
                style={{
                  padding: '8px 10px',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  background: expandedAgent === agent.name ? '#eff6ff' : 'transparent',
                  borderLeft: expandedAgent === agent.name ? '3px solid var(--color-primary)' : '3px solid transparent',
                  opacity: agent.enabled ? 1 : 0.5,
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 500, display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Bot size={13} color={agent.enabled ? 'var(--color-primary)' : '#9ca3af'} />
                  {agent.display_name}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px', paddingLeft: '19px' }}>
                  {agent.model || '使用默认模型'}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          {agents.filter(a => a.name === expandedAgent).map(agent => {
            const agentModelInFetched = !agent.model || fetchedLlmModels.includes(agent.model);
            return (
              <div key={agent.name}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
                  <div>
                    <h3 style={{ fontSize: '16px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Bot size={20} color="var(--color-primary)" />
                      {agent.display_name}
                    </h3>
                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>{agent.description}</p>
                  </div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' }}>
                      <input
                        type="checkbox"
                        checked={agent.enabled}
                        onChange={(e) => handleAgentChange(agent.name, 'enabled', e.target.checked)}
                        style={{ width: '16px', height: '16px', cursor: 'pointer' }}
                      />
                      启用
                    </label>
                    <button
                      onClick={() => handleSaveAgent(agent)}
                      disabled={agentsSaving === agent.name}
                      style={{
                        padding: '6px 14px',
                        background: agentsSaving === agent.name ? '#94a3b8' : '#059669',
                        color: 'white',
                        border: 'none',
                        borderRadius: '6px',
                        cursor: agentsSaving === agent.name ? 'not-allowed' : 'pointer',
                        fontSize: '13px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      <Save size={13} /> {agentsSaving === agent.name ? '保存中...' : '保存'}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px', gap: '8px' }}>
                      <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>使用模型</label>
                      <button
                        type="button"
                        onClick={() => {
                          if (agentUseCustom === agent.name) {
                            setAgentUseCustom('');
                          } else {
                            setAgentUseCustom(agent.name);
                            setAgentCustomModel(agent.model || '');
                          }
                        }}
                        style={{ fontSize: '12px', color: 'var(--color-primary)', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                      >
                        {agentUseCustom === agent.name ? '返回下拉选择' : '手动填写模型 ID'}
                      </button>
                    </div>

                    {agentUseCustom === agent.name ? (
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <input
                          type="text"
                          value={agentCustomModel}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAgentCustomModel(val);
                            handleAgentChange(agent.name, 'model', val.trim());
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              handleAgentChange(agent.name, 'model', agentCustomModel.trim());
                              setAgentUseCustom('');
                            }
                          }}
                          placeholder="输入端点支持的完整模型 ID（留空则跟随全局默认）"
                          style={{ flex: 1, padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            handleAgentChange(agent.name, 'model', agentCustomModel.trim());
                            setAgentUseCustom('');
                          }}
                          style={{ padding: '8px 14px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
                        >
                          确认
                        </button>
                      </div>
                    ) : (
                      <select
                        value={agent.model}
                        onChange={(e) => handleAgentChange(agent.name, 'model', e.target.value)}
                        style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
                      >
                        <option value="">
                          跟随全局默认模型（推荐{model ? `：${model}` : ''}）
                        </option>
                        {!agentModelInFetched && agent.model && (
                          <option value={agent.model}>{agent.model}（当前自定义）</option>
                        )}
                        {fetchedLlmModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    )}

                    <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                      <span>
                        当前: <code style={{ background: '#f1f5f9', padding: '1px 4px', borderRadius: '3px', color: '#334155' }}>{agent.model || '跟随全局默认'}</code>
                      </span>
                      {agent.model && (
                        <button
                          type="button"
                          onClick={() => {
                            handleAgentChange(agent.name, 'model', '');
                            if (agentUseCustom === agent.name) setAgentCustomModel('');
                          }}
                          style={{ fontSize: '11px', color: '#dc2626', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}
                        >
                          清除
                        </button>
                      )}
                      {fetchedLlmModels.length === 0 && (
                        <button
                          type="button"
                          onClick={() => handleSelectTab('llm')}
                          style={{ fontSize: '11px', color: 'var(--color-primary)', background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                        >
                          前往「模型配置」实时获取模型列表
                        </button>
                      )}
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>Temperature</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <input
                        type="range"
                        min="0"
                        max="1"
                        step="0.1"
                        value={agent.temperature}
                        onChange={(e) => handleAgentChange(agent.name, 'temperature', parseFloat(e.target.value))}
                        style={{ flex: 1 }}
                      />
                      <span style={{ fontSize: '14px', fontWeight: 600, minWidth: '32px', textAlign: 'center' }}>{agent.temperature}</span>
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                      低值=精确稳定，高值=创意多样
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>最大Token数</label>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <select
                        value={[1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072].includes(agent.max_tokens) ? agent.max_tokens : 'custom'}
                        onChange={(e) => {
                          if (e.target.value !== 'custom') {
                            handleAgentChange(agent.name, 'max_tokens', parseInt(e.target.value));
                          }
                        }}
                        style={{ flex: 1, padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
                      >
                        <option value={1024}>1,024</option>
                        <option value={2048}>2,048</option>
                        <option value={4096}>4,096</option>
                        <option value={8192}>8,192</option>
                        <option value={16384}>16,384</option>
                        <option value={32768}>32,768</option>
                        <option value={65536}>65,536</option>
                        <option value={131072}>131,072</option>
                        <option value="custom">自定义...</option>
                      </select>
                      {![1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072].includes(agent.max_tokens) && (
                        <input
                          type="number"
                          value={agent.max_tokens}
                          onChange={(e) => handleAgentChange(agent.name, 'max_tokens', parseInt(e.target.value) || 4096)}
                          min={256}
                          max={200000}
                          style={{ width: '100px', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px' }}
                        />
                      )}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                      不同模型支持的最大值不同，超出会被自动截断
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>Agent名称</label>
                    <input
                      type="text"
                      value={agent.display_name}
                      onChange={(e) => handleAgentChange(agent.name, 'display_name', e.target.value)}
                      style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                    />
                  </div>
                </div>

                <div style={{ marginTop: '20px', padding: '12px', background: '#f8fafc', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                  <h4 style={{ fontSize: '12px', fontWeight: 600, marginBottom: '6px', color: 'var(--color-text-secondary)' }}>配置建议</h4>
                  <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', lineHeight: '1.8' }}>
                    {agent.name === 'interpret' && '招标解读需要精确提取信息，建议使用强推理/长上下文模型，Temperature 设为 0.1-0.3'}
                    {agent.name === 'outline' && '大纲生成需要结构化思维，建议使用中等 Temperature (0.4-0.6) 与综合能力较强的模型'}
                    {agent.name === 'content' && '内容生成需要丰富度与专业表达，建议使用较高 Temperature (0.6-0.8) 与长输出能力较强的模型'}
                    {agent.name === 'check' && '质量检查需要精确判断与逐条核验，建议使用低 Temperature (0.1-0.2) 与指令遵循能力强的模型'}
                    {agent.name === 'format' && '格式排版为规则性任务，建议使用最低 Temperature，跟随全局默认模型即可'}
                    {agent.name === 'final_check' && '终审需要全面严谨，建议使用强推理模型，Temperature 设为 0.1'}
                    {agent.name === 'export' && '导出为确定性任务，Temperature 设为 0 即可，跟随全局默认模型即可'}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  const renderRbacTab = () => (
    <div>
      {rbacLoading && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
          <Loader2 size={14} className="animate-spin" /> 加载中...
        </div>
      )}

      {rbacMessage && (
        <div style={{
          marginBottom: '12px',
          padding: '8px 12px',
          borderRadius: '6px',
          fontSize: '13px',
          background: rbacMessage.type === 'success' ? '#ecfdf5' : '#fef2f2',
          color: rbacMessage.type === 'success' ? '#059669' : '#dc2626',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}>
          <span>{rbacMessage.text}</span>
          <button onClick={() => setRbacMessage(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px' }}>
            <X size={14} />
          </button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '280px 1fr', gap: '20px', marginBottom: '24px' }}>
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '16px', border: '1px solid var(--color-border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <h4 style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>角色列表</h4>
            <button
              onClick={() => setShowCreateRoleDialog(true)}
              style={{ padding: '4px 10px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}
            >
              <Plus size={12} /> 新建角色
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {rbacRoles.map(role => (
              <div
                key={role.id}
                onClick={() => setSelectedRoleId(role.id)}
                style={{
                  padding: '8px 10px',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  background: selectedRoleId === role.id ? '#eff6ff' : 'transparent',
                  borderLeft: selectedRoleId === role.id ? '3px solid var(--color-primary)' : '3px solid transparent',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 500, display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <Shield size={13} color={selectedRoleId === role.id ? 'var(--color-primary)' : '#64748b'} />
                  {role.display_name}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px', paddingLeft: '19px' }}>
                  {role.description || '无描述'} · {(role.permissions || []).length}项权限
                </div>
              </div>
            ))}
            {rbacRoles.length === 0 && (
              <div style={{ textAlign: 'center', padding: '20px', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
                暂无角色
                <button
                  onClick={handleInitRbac}
                  style={{ display: 'block', margin: '8px auto 0', padding: '4px 12px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '12px' }}
                >
                  初始化默认角色
                </button>
              </div>
            )}
          </div>
        </div>

        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          {selectedRole ? (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '20px' }}>
                <div style={{ flex: 1 }}>
                  <div style={{ marginBottom: '12px' }}>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>角色名称</label>
                    <input
                      type="text"
                      value={selectedRole.display_name}
                      onChange={(e) => {
                        setRbacRoles(prev => prev.map(r => r.id === selectedRole.id ? { ...r, display_name: e.target.value } : r));
                      }}
                      style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                    />
                  </div>
                  <div>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>角色描述</label>
                    <input
                      type="text"
                      value={selectedRole.description}
                      onChange={(e) => {
                        setRbacRoles(prev => prev.map(r => r.id === selectedRole.id ? { ...r, description: e.target.value } : r));
                      }}
                      style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
                    />
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px', marginLeft: '12px', flexShrink: 0 }}>
                  <button
                    onClick={() => handleUpdateRole(selectedRole)}
                    style={{ padding: '6px 14px', background: '#059669', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '4px' }}
                  >
                    <Save size={13} /> 保存
                  </button>
                  <button
                    onClick={() => handleDeleteRole(selectedRole.id)}
                    style={{ padding: '6px 14px', background: '#dc2626', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '4px' }}
                  >
                    <Trash2 size={13} /> 删除
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: '20px' }}>
                <h4 style={{ fontSize: '14px', fontWeight: 600, marginBottom: '12px' }}>权限配置</h4>
                <div style={{ border: '1px solid var(--color-border)', borderRadius: '8px', overflow: 'hidden' }}>
                  {Object.entries(permissionsByCategory).map(([category, perms]) => (
                    <div key={category}>
                      <div
                        onClick={() => toggleCategory(category)}
                        style={{
                          padding: '10px 12px',
                          background: '#f8fafc',
                          borderBottom: '1px solid var(--color-border)',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          fontSize: '13px',
                          fontWeight: 600,
                        }}
                      >
                        {expandedCategories.has(category) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        {category}
                        <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)', fontWeight: 400 }}>
                          ({perms.filter(p => selectedRolePermissionIds.has(p.id)).length}/{perms.length})
                        </span>
                      </div>
                      {expandedCategories.has(category) && (
                        <div style={{ padding: '8px 12px 8px 32px', borderBottom: '1px solid var(--color-border)' }}>
                          {perms.map(perm => (
                            <label
                              key={perm.id}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                padding: '4px 0',
                                cursor: 'pointer',
                                fontSize: '13px',
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={selectedRolePermissionIds.has(perm.id)}
                                onChange={() => handleTogglePermission(selectedRole.id, perm.id, selectedRolePermissionIds.has(perm.id))}
                                style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                              />
                              <span>{perm.name}</span>
                              <span style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>- {perm.description}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                  {Object.keys(permissionsByCategory).length === 0 && (
                    <div style={{ padding: '20px', textAlign: 'center', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
                      暂无权限数据
                    </div>
                  )}
                </div>
              </div>

              <div>
                <h4 style={{ fontSize: '14px', fontWeight: 600, marginBottom: '12px' }}>
                  <Users size={14} style={{ verticalAlign: 'middle', marginRight: '4px' }} />
                  拥有此角色的用户 ({(selectedRole.users || []).length})
                </h4>
                {(selectedRole.users || []).length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {(selectedRole.users || []).map(user => (
                      <div
                        key={user.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '8px 12px',
                          border: '1px solid var(--color-border)',
                          borderRadius: '6px',
                          fontSize: '13px',
                        }}
                      >
                        <div>
                          <span style={{ fontWeight: 500 }}>{user.name}</span>
                          <span style={{ color: 'var(--color-text-secondary)', marginLeft: '8px', fontSize: '12px' }}>{user.email}</span>
                        </div>
                        <button
                          onClick={() => handleRemoveRoleFromUser(user.id, selectedRole.id)}
                          style={{ background: 'none', border: '1px solid #fca5a5', color: '#dc2626', borderRadius: '4px', cursor: 'pointer', padding: '2px 8px', fontSize: '12px' }}
                        >
                          移除
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ textAlign: 'center', padding: '16px', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
                    暂无用户拥有此角色
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '60px', color: 'var(--color-text-secondary)', fontSize: '14px' }}>
              <Shield size={40} style={{ marginBottom: '12px', opacity: 0.3 }} />
              <div>请从左侧选择一个角色查看详情</div>
            </div>
          )}
        </div>
      </div>

      <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Users size={18} /> 用户管理
          </h3>
          <button
            onClick={() => setShowCreateUserDialog(true)}
            style={{ padding: '6px 14px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', display: 'flex', alignItems: 'center', gap: '4px' }}
          >
            <UserPlus size={14} /> 新建用户
          </button>
        </div>

        {rbacUsers.length > 0 ? (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid var(--color-border)' }}>
                <th style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: '12px' }}>姓名</th>
                <th style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: '12px' }}>邮箱</th>
                <th style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: '12px' }}>角色</th>
                <th style={{ textAlign: 'right', padding: '8px 12px', fontWeight: 600, color: 'var(--color-text-secondary)', fontSize: '12px' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {rbacUsers.map(user => (
                <tr key={user.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                  <td style={{ padding: '10px 12px', fontWeight: 500 }}>{user.name}</td>
                  <td style={{ padding: '10px 12px', color: 'var(--color-text-secondary)' }}>{user.email}</td>
                  <td style={{ padding: '10px 12px' }}>
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                      {(user.roles || []).map(role => (
                        <span key={role.id} style={{ padding: '2px 8px', background: '#eff6ff', color: '#1a56db', borderRadius: '10px', fontSize: '11px' }}>
                          {role.display_name}
                        </span>
                      ))}
                      {(user.roles || []).length === 0 && (
                        <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>无角色</span>
                      )}
                    </div>
                  </td>
                  <td style={{ padding: '10px 12px', textAlign: 'right' }}>
                    <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                      <button
                        onClick={() => {
                          setEditingUserId(user.id);
                          setEditUserName(user.name);
                          setEditUserEmail(user.email);
                        }}
                        style={{ padding: '4px 10px', background: '#f0f9ff', color: '#1a56db', border: '1px solid #bfdbfe', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}
                      >
                        编辑
                      </button>
                      {deleteConfirmId === user.id ? (
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            onClick={() => handleDeleteUser(user.id)}
                            style={{ padding: '4px 10px', background: '#dc2626', color: 'white', border: 'none', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}
                          >
                            确认
                          </button>
                          <button
                            onClick={() => setDeleteConfirmId('')}
                            style={{ padding: '4px 10px', background: '#f1f5f9', color: '#64748b', border: '1px solid var(--color-border)', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          onClick={() => setDeleteConfirmId(user.id)}
                          style={{ padding: '4px 10px', background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
            暂无用户数据
          </div>
        )}
      </div>

      {showCreateRoleDialog && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
          <div style={{ background: 'white', borderRadius: '12px', padding: '24px', width: '400px', maxWidth: '90vw' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>新建角色</h3>
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>角色标识 (name)</label>
              <input
                type="text"
                value={newRoleName}
                onChange={(e) => setNewRoleName(e.target.value)}
                placeholder="如: editor"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>显示名称</label>
              <input
                type="text"
                value={newRoleDisplayName}
                onChange={(e) => setNewRoleDisplayName(e.target.value)}
                placeholder="如: 编辑者"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: '16px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>描述</label>
              <input
                type="text"
                value={newRoleDescription}
                onChange={(e) => setNewRoleDescription(e.target.value)}
                placeholder="角色描述"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => { setShowCreateRoleDialog(false); setNewRoleName(''); setNewRoleDisplayName(''); setNewRoleDescription(''); }}
                style={{ padding: '6px 14px', background: '#f1f5f9', color: '#64748b', border: '1px solid var(--color-border)', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
              >
                取消
              </button>
              <button
                onClick={handleCreateRole}
                disabled={!newRoleName || !newRoleDisplayName}
                style={{ padding: '6px 14px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: !newRoleName || !newRoleDisplayName ? 'not-allowed' : 'pointer', fontSize: '13px' }}
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {showCreateUserDialog && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
          <div style={{ background: 'white', borderRadius: '12px', padding: '24px', width: '400px', maxWidth: '90vw' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>新建用户</h3>
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>姓名</label>
              <input
                type="text"
                value={newUserName}
                onChange={(e) => setNewUserName(e.target.value)}
                placeholder="用户姓名"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>邮箱</label>
              <input
                type="email"
                value={newUserEmail}
                onChange={(e) => setNewUserEmail(e.target.value)}
                placeholder="user@example.com"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: '16px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>密码</label>
              <input
                type="password"
                value={newUserPassword}
                onChange={(e) => setNewUserPassword(e.target.value)}
                placeholder="设置密码"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => { setShowCreateUserDialog(false); setNewUserName(''); setNewUserEmail(''); setNewUserPassword(''); }}
                style={{ padding: '6px 14px', background: '#f1f5f9', color: '#64748b', border: '1px solid var(--color-border)', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
              >
                取消
              </button>
              <button
                onClick={handleCreateUser}
                disabled={!newUserName || !newUserEmail || !newUserPassword}
                style={{ padding: '6px 14px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: !newUserName || !newUserEmail || !newUserPassword ? 'not-allowed' : 'pointer', fontSize: '13px' }}
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {editingUserId && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 }}>
          <div style={{ background: 'white', borderRadius: '12px', padding: '24px', width: '400px', maxWidth: '90vw' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>编辑用户</h3>
            <div style={{ marginBottom: '12px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>姓名</label>
              <input
                type="text"
                value={editUserName}
                onChange={(e) => setEditUserName(e.target.value)}
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: '16px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>邮箱</label>
              <input
                type="email"
                value={editUserEmail}
                onChange={(e) => setEditUserEmail(e.target.value)}
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => setEditingUserId('')}
                style={{ padding: '6px 14px', background: '#f1f5f9', color: '#64748b', border: '1px solid var(--color-border)', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
              >
                取消
              </button>
              <button
                onClick={handleUpdateUser}
                style={{ padding: '6px 14px', background: 'var(--color-primary)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontSize: '13px' }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const renderSkillsTab = () => (
    <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
      <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '16px' }}>已注册 Skill ({skills.length})</h3>
      {skills.length === 0 ? (
        <p style={{ color: 'var(--color-text-secondary)', fontSize: '13px' }}>暂无注册的 Skill</p>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
          {skills.map((skill, i) => (
            <div
              key={i}
              style={{
                padding: '10px 12px',
                border: '1px solid var(--color-border)',
                borderRadius: '8px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600 }}>{(skill as Record<string, unknown>).name as string || '-'}</div>
                <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>{(skill as Record<string, unknown>).description as string || '-'}</div>
              </div>
              <span style={{
                fontSize: '11px',
                padding: '2px 8px',
                borderRadius: '10px',
                background: '#eff6ff',
                color: '#1a56db',
              }}>
                {(skill as Record<string, unknown>).category as string || '-'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderConnectionTab = () => {
    const isLocalStarting = connActiveMode === 'local' && connBackendStatus?.state === 'starting';
    const localBackendError =
      connActiveMode === 'local' && connBackendStatus?.state === 'error' ? connBackendStatus.error : null;
    const effectiveDbLabel = formatDbType(connHealth?.db_type || dbType);
    const normalizedRemotePreview =
      connDraftMode === 'remote' && connDraftRemoteUrl.trim() ? normalizeApiBase(connDraftRemoteUrl) : '';

    const statusBadge = (() => {
      if (isLocalStarting) {
        return { color: '#d97706', bg: '#fef3c7', text: '本地服务启动中...' };
      }
      if (connHealthChecking && !connHealth) {
        return { color: '#64748b', bg: '#f1f5f9', text: '检测连接中...' };
      }
      if (connHealth) {
        if (connHealth.db_ready) {
          return { color: '#15803d', bg: '#dcfce7', text: `已连接 · ${effectiveDbLabel}` };
        }
        return { color: '#b45309', bg: '#fef3c7', text: `数据库未就绪 · ${effectiveDbLabel}` };
      }
      return { color: '#dc2626', bg: '#fee2e2', text: '未连接' };
    })();

    return (
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '20px' }}>
        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '6px' }}>服务连接模式切换</h3>
          <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginBottom: '18px' }}>
            个人使用推荐本地单机模式（SQLite 免登录直进工作台）；多人协作可随时切换至远程团队服务端。
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '16px' }}>
            <button
              type="button"
              onClick={() => {
                setConnDraftMode('local');
                setConnTestResult(null);
                setConnFeedback(null);
              }}
              style={{
                textAlign: 'left',
                padding: '12px',
                borderRadius: '10px',
                border: connDraftMode === 'local' ? '1.5px solid #059669' : '1px solid var(--color-border)',
                background: connDraftMode === 'local' ? '#ecfdf5' : '#f8fafc',
                cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>
                <Laptop size={15} color={connDraftMode === 'local' ? '#059669' : '#64748b'} />
                本地单机模式
              </div>
              <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                SQLite 本地存储 · 免账号密码登录
              </div>
            </button>

            <button
              type="button"
              onClick={() => {
                setConnDraftMode('remote');
                setConnTestResult(null);
                setConnFeedback(null);
              }}
              style={{
                textAlign: 'left',
                padding: '12px',
                borderRadius: '10px',
                border: connDraftMode === 'remote' ? '1.5px solid #2563eb' : '1px solid var(--color-border)',
                background: connDraftMode === 'remote' ? '#eff6ff' : '#f8fafc',
                cursor: 'pointer',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', fontWeight: 600, color: '#0f172a' }}>
                <Server size={15} color={connDraftMode === 'remote' ? '#2563eb' : '#64748b'} />
                远程团队服务器
              </div>
              <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px' }}>
                共享项目数据 · 账号登录与 RBAC 权限
              </div>
            </button>
          </div>

          {connDraftMode === 'local' ? (
            <div style={{ marginBottom: '16px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
                本地服务端口
              </label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={connDraftLocalPort}
                  onChange={(e) => setConnDraftLocalPort(e.target.value)}
                  style={{ width: '120px', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px' }}
                />
                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', wordBreak: 'break-all' }}>
                  http://127.0.0.1:{connDraftLocalPort || '8000'}/api
                </span>
              </div>
            </div>
          ) : (
            <div style={{ marginBottom: '16px' }}>
              <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
                远程服务器地址
              </label>
              <input
                type="text"
                value={connDraftRemoteUrl}
                onChange={(e) => setConnDraftRemoteUrl(e.target.value)}
                placeholder="http://192.168.1.100:8000"
                style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', boxSizing: 'border-box' }}
              />
              <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px', wordBreak: 'break-all' }}>
                {normalizedRemotePreview
                  ? `实际接口基址: ${normalizedRemotePreview}`
                  : '可输入 http://IP:端口 或域名，保存时自动补全 /api 后缀'}
              </div>
            </div>
          )}

          {connTestResult && (
            <div style={{
              marginBottom: '14px',
              padding: '10px 12px',
              borderRadius: '8px',
              fontSize: '12px',
              display: 'flex',
              alignItems: 'flex-start',
              gap: '8px',
              background: connTestResult.ok ? '#f0fdf4' : connTestResult.degraded ? '#fffbeb' : '#fef2f2',
              border: `1px solid ${connTestResult.ok ? '#bbf7d0' : connTestResult.degraded ? '#fde68a' : '#fecaca'}`,
              color: connTestResult.ok ? '#166534' : connTestResult.degraded ? '#92400e' : '#b91c1c',
            }}>
              {connTestResult.ok ? (
                <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '1px' }} />
              ) : (
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '1px' }} />
              )}
              <span>
                {connTestResult.message}
                {connTestResult.dbType ? ` · 数据库: ${connTestResult.dbType}` : ''}
                {typeof connTestResult.authRequired === 'boolean'
                  ? ` · ${connTestResult.authRequired ? '需账号登录' : '免登录'}`
                  : ''}
                {connTestResult.latencyMs !== undefined ? ` · ${connTestResult.latencyMs}ms` : ''}
              </span>
            </div>
          )}

          {connFeedback && (
            <div style={{
              marginBottom: '14px',
              padding: '10px 12px',
              borderRadius: '8px',
              fontSize: '12px',
              background: connFeedback.type === 'success' ? '#eff6ff' : '#fef2f2',
              border: `1px solid ${connFeedback.type === 'success' ? '#bfdbfe' : '#fecaca'}`,
              color: connFeedback.type === 'success' ? '#1e40af' : '#b91c1c',
            }}>
              {connFeedback.text}
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={handleTestServerConnection}
              disabled={connTesting || connSaving}
              style={{
                flex: 1,
                padding: '9px 14px',
                background: 'white',
                color: '#334155',
                border: '1px solid #cbd5e1',
                borderRadius: '6px',
                cursor: connTesting ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
              }}
            >
              {connTesting ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : null}
              {connTesting ? '测试中...' : '测试连接'}
            </button>
            <button
              type="button"
              onClick={handleSaveServerConnection}
              disabled={connSaving || connTesting}
              style={{
                flex: 1,
                padding: '9px 14px',
                background: connSaving ? '#94a3b8' : 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                cursor: connSaving ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
              }}
            >
              {connSaving ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={14} />}
              {connSaving ? '切换中...' : '保存并生效'}
            </button>
          </div>
        </div>

        <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>当前连接状态</h3>
            <button
              type="button"
              onClick={() => { void refreshConnectionHealth(connActiveApiBase); }}
              disabled={connHealthChecking}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '5px 10px',
                borderRadius: '6px',
                border: '1px solid var(--color-border)',
                background: '#f8fafc',
                color: '#475569',
                fontSize: '12px',
                cursor: connHealthChecking ? 'not-allowed' : 'pointer',
              }}
            >
              <RefreshCw size={12} style={connHealthChecking ? { animation: 'spin 1s linear infinite' } : undefined} />
              刷新状态
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '13px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', background: '#f8fafc', borderRadius: '8px' }}>
              <span style={{ color: 'var(--color-text-secondary)' }}>当前运行模式</span>
              <span style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '2px 10px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 600,
                background: authRequired ? '#eff6ff' : '#ecfdf5',
                color: authRequired ? '#1d4ed8' : '#047857',
              }}>
                {authRequired ? <Server size={12} /> : <Laptop size={12} />}
                {authRequired ? '远程团队服务端' : '本地单机（免登录）'}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', background: '#f8fafc', borderRadius: '8px' }}>
              <span style={{ color: 'var(--color-text-secondary)' }}>服务健康状态</span>
              <span style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '2px 10px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 500,
                background: statusBadge.bg,
                color: statusBadge.color,
              }}>
                {statusBadge.text}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', background: '#f8fafc', borderRadius: '8px' }}>
              <span style={{ color: 'var(--color-text-secondary)' }}>登录与权限机制</span>
              <span style={{ fontWeight: 500 }}>
                {authRequired ? '需账号密码登录 · 启用 RBAC 权限' : '免登录直通工作台'}
              </span>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 12px', background: '#f8fafc', borderRadius: '8px' }}>
              <span style={{ color: 'var(--color-text-secondary)' }}>数据库引擎</span>
              <span style={{ fontWeight: 500 }}>{effectiveDbLabel}</span>
            </div>

            <div style={{ padding: '10px 12px', background: '#f8fafc', borderRadius: '8px' }}>
              <div style={{ color: 'var(--color-text-secondary)', marginBottom: '4px', fontSize: '12px' }}>当前生效接口基址</div>
              <code style={{ fontSize: '12px', color: '#0f172a', wordBreak: 'break-all' }}>{connActiveApiBase}</code>
            </div>

            {(localBackendError || (!connHealth && !isLocalStarting && !connHealthChecking && connHealthError)) && (
              <div style={{
                padding: '10px 12px',
                borderRadius: '8px',
                background: '#fffbeb',
                border: '1px solid #fde68a',
                color: '#92400e',
                fontSize: '12px',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '6px',
              }}>
                <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{localBackendError || connHealthError}</span>
              </div>
            )}

            <div style={{ display: 'flex', gap: '8px', marginTop: '4px', flexWrap: 'wrap' }}>
              {isElectron && connActiveMode === 'local' && (
                <button
                  type="button"
                  onClick={handleRestartLocalBackend}
                  disabled={connRestarting}
                  style={{
                    padding: '7px 12px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    background: 'white',
                    color: '#334155',
                    fontSize: '12px',
                    fontWeight: 500,
                    cursor: connRestarting ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  <RefreshCw size={12} style={connRestarting ? { animation: 'spin 1s linear infinite' } : undefined} />
                  {connRestarting ? '重启中...' : '重启本地内置服务'}
                </button>
              )}

              <button
                type="button"
                onClick={() => navigate('/login?switch=1')}
                style={{
                  padding: '7px 12px',
                  borderRadius: '6px',
                  border: '1px solid #bfdbfe',
                  background: '#eff6ff',
                  color: '#1d4ed8',
                  fontSize: '12px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <ExternalLink size={12} />
                打开连接与登录引导页
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const tabs: Array<{ key: SettingsTab; label: string; icon: React.ReactNode }> = [
    { key: 'agents', label: '智能体模型配置', icon: <Bot size={14} /> },
    { key: 'llm', label: '模型配置', icon: <Cpu size={14} /> },
    { key: 'connection', label: '服务连接', icon: <Server size={14} /> },
    ...(authRequired
      ? [{ key: 'rbac' as SettingsTab, label: '权限管理', icon: <Shield size={14} /> }]
      : []),
    { key: 'skills', label: 'Skill管理', icon: <Settings size={14} /> },
  ];

  return (
    <div>
      <div style={{ marginBottom: '32px' }}>
        <h2 style={{ fontSize: '24px', fontWeight: 700 }}>平台设置</h2>
        <p style={{ fontSize: '14px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
          {authRequired
            ? '多智能体模型配置、LLM 与 Embedding 向量模型配置、服务连接、权限管理、Skill管理'
            : '多智能体模型配置、LLM 与 Embedding 向量模型配置、服务连接、Skill管理'}
        </p>
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '20px', flexWrap: 'wrap' }}>
        {tabs.map(tab => (
          <button
            key={tab.key}
            onClick={() => handleSelectTab(tab.key)}
            style={{
              padding: '8px 16px',
              background: activeTab === tab.key ? 'var(--color-primary)' : 'var(--color-surface)',
              color: activeTab === tab.key ? 'white' : 'var(--color-text)',
              border: `1px solid ${activeTab === tab.key ? 'var(--color-primary)' : 'var(--color-border)'}`,
              borderRadius: '8px',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 500,
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            {tab.icon} {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'llm' && renderLLMTab()}
      {activeTab === 'agents' && renderAgentsTab()}
      {activeTab === 'connection' && renderConnectionTab()}
      {activeTab === 'rbac' && authRequired && renderRbacTab()}
      {activeTab === 'skills' && renderSkillsTab()}
    </div>
  );
}
