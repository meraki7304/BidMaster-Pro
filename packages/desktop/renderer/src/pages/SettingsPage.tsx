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
  ImageIcon,
  KeyRound,
  Layers,
  Star,
  Eye,
  EyeOff,
  Check,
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
  type AgentModelConfig,
  type BackendStatus,
  type ConnectionMode,
  type HealthCheckResponse,
  type ImageProtocolInfo,
  type LlmProtocol,
  type LlmProtocolInfo,
  type ModelBindingItem,
  type ModelCapability,
  type ModelProviderItem,
  type UpdateModelProviderRequest,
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

const DEFAULT_IMAGE_PROTOCOLS: ImageProtocolInfo[] = [
  { id: 'openai_image', name: 'OpenAI 兼容 (/images/generations)', endpoint_hint: '/images/generations' },
  { id: 'siliconflow_image', name: '硅基流动 (/v1/images/generations)', endpoint_hint: '/v1/images/generations' },
  { id: 'volcengine_ark', name: '火山方舟 Ark (/images/generations)', endpoint_hint: '/images/generations' },
  { id: 'dashscope_image', name: '阿里百炼通义万相', endpoint_hint: '/api/v1/services/aigc/text2image/image-synthesis' },
  { id: 'google_imagen', name: 'Google Imagen', endpoint_hint: '/models/{model}:predict' },
  { id: 'builtin_free', name: '内置免费体验服务' },
];

const IMAGE_SIZE_OPTIONS = [
  { value: 'landscape_16_9', label: '横版 16:9（推荐）' },
  { value: 'landscape_4_3', label: '横版 4:3' },
  { value: 'portrait_4_3', label: '竖版 4:3' },
  { value: 'portrait_16_9', label: '竖版 16:9' },
  { value: 'square_hd', label: '方形 高清' },
  { value: 'square', label: '方形' },
];

const CAPABILITY_META: Record<
  ModelCapability,
  { label: string; shortLabel: string; bg: string; color: string; border: string; activeBg: string }
> = {
  llm: {
    label: '对话 (LLM)',
    shortLabel: '对话',
    bg: '#eff6ff',
    color: '#1d4ed8',
    border: '#bfdbfe',
    activeBg: '#2563eb',
  },
  embedding: {
    label: '向量 (Embedding)',
    shortLabel: '向量',
    bg: '#ecfdf5',
    color: '#047857',
    border: '#a7f3d0',
    activeBg: '#059669',
  },
  image: {
    label: 'AI 配图 (文生图)',
    shortLabel: '配图',
    bg: '#f5f3ff',
    color: '#6d28d9',
    border: '#ddd6fe',
    activeBg: '#7c3aed',
  },
};

const EMPTY_BINDINGS: {
  llm: ModelBindingItem<'llm'>;
  embedding: ModelBindingItem<'embedding'>;
  image: ModelBindingItem<'image'>;
} = {
  llm: { capability: 'llm', provider_id: '', model: '', config: {} },
  embedding: { capability: 'embedding', provider_id: '', model: '', config: {} },
  image: {
    capability: 'image',
    provider_id: 'builtin_free',
    model: '',
    config: { default_size: 'landscape_16_9', remove_watermark: true },
  },
};

function normalizeLlmProtocol(raw?: string | null): LlmProtocol {
  if (raw === 'openai_responses' || raw === 'anthropic') {
    return raw;
  }
  return 'openai';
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

function isBuiltinFreeProvider(provider?: Pick<ModelProviderItem, 'id' | 'image_protocol'> | null): boolean {
  return Boolean(provider && (provider.id === 'builtin_free' || provider.image_protocol === 'builtin_free'));
}

function encodeBindingValue(providerId: string, model: string): string {
  if (!providerId) return '';
  return `${providerId}::${model || ''}`;
}

function decodeBindingValue(encoded: string): { provider_id: string; model: string } {
  if (!encoded) return { provider_id: '', model: '' };
  const sepIdx = encoded.indexOf('::');
  if (sepIdx === -1) return { provider_id: encoded, model: '' };
  return {
    provider_id: encoded.slice(0, sepIdx),
    model: encoded.slice(sepIdx + 2),
  };
}

function ProviderIcon({
  providerId,
  isBuiltin = true,
  size = 24,
}: {
  providerId: string;
  isBuiltin?: boolean;
  size?: number;
}) {
  const id = (providerId || '').toLowerCase();
  const radius = Math.max(5, Math.round(size * 0.28));
  const innerSize = Math.round(size * 0.62);

  const badgeStyle = (bg: string, border: string): React.CSSProperties => ({
    width: `${size}px`,
    height: `${size}px`,
    borderRadius: `${radius}px`,
    background: bg,
    border: `1px solid ${border}`,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  });

  if (id === 'siliconflow') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #eef2ff 0%, #e0e7ff 100%)', '#c7d2fe')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5 8.5C7.2 5.8 11.2 5.2 14.5 6.8C16.8 7.9 18.4 7.7 19.5 6.5" stroke="#4f46e5" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M4.5 12.5C7.5 10.2 11.5 10.2 14.5 12C16.8 13.4 18.5 13 19.8 11.6" stroke="#6366f1" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M5.5 16.8C8.1 15 11.7 15.2 14.4 16.9C16.4 18.1 18.2 17.8 19.5 16.5" stroke="#818cf8" strokeWidth="2.3" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  if (id === 'deepseek') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #eff6ff 0%, #dbeafe 100%)', '#93c5fd')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M4.5 14.5C5.2 9.5 9.2 6.5 13.8 6.8C16.8 7 19.2 8.8 20 11.5C17.8 11.3 16.2 12.2 15.2 13.8C13.9 16 11.5 17.5 8.5 17.5C6.5 17.5 5 16.3 4.5 14.5Z"
            fill="#2563eb"
          />
          <path d="M16.5 10.5C17.6 8.3 19.4 7 21 6.5C20.5 8.5 20.1 10.1 18.8 11.6" stroke="#1d4ed8" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="10.2" cy="11.6" r="1.2" fill="white" />
        </svg>
      </span>
    );
  }

  if (id === 'dashscope') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #fff7ed 0%, #ffedd5 100%)', '#fdba74')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3.5L20 9L12 14.5L4 9L12 3.5Z" fill="#f97316" />
          <path d="M4.5 13.5L12 18.5L19.5 13.5" stroke="#ea580c" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M7.5 17.2L12 20.2L16.5 17.2" stroke="#fb923c" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (id === 'volcengine') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #eff6ff 0%, #e0f2fe 100%)', '#7dd3fc')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3.5 18L10 6.5L14.8 15L17.2 11.2L20.8 18H3.5Z" fill="#0284c7" />
          <path d="M10 6.5L12.5 10.8L9.8 12.2L8.2 9.8L10 6.5Z" fill="#38bdf8" />
          <circle cx="16.8" cy="6.8" r="2" fill="#f97316" />
        </svg>
      </span>
    );
  }

  if (id === 'openai') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #ecfdf5 0%, #d1fae5 100%)', '#6ee7b7')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="3" stroke="#0f766e" strokeWidth="1.9" />
          <path d="M12 4.2V9M12 15V19.8M5.2 8.1L9.4 10.5M14.6 13.5L18.8 15.9M18.8 8.1L14.6 10.5M9.4 13.5L5.2 15.9" stroke="#0d9488" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="12" cy="4.2" r="1.5" fill="#0f766e" />
          <circle cx="18.8" cy="8.1" r="1.5" fill="#0f766e" />
          <circle cx="18.8" cy="15.9" r="1.5" fill="#0f766e" />
          <circle cx="12" cy="19.8" r="1.5" fill="#0f766e" />
          <circle cx="5.2" cy="15.9" r="1.5" fill="#0f766e" />
          <circle cx="5.2" cy="8.1" r="1.5" fill="#0f766e" />
        </svg>
      </span>
    );
  }

  if (id === 'google') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #eff6ff 0%, #ede9fe 100%)', '#bfdbfe')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3C12.9 8.1 15.9 11.1 21 12C15.9 12.9 12.9 15.9 12 21C11.1 15.9 8.1 12.9 3 12C8.1 11.1 11.1 8.1 12 3Z"
            fill="#2563eb"
          />
          <circle cx="18.2" cy="5.8" r="1.4" fill="#7c3aed" />
        </svg>
      </span>
    );
  }

  if (id === 'ollama') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #f8fafc 0%, #e2e8f0 100%)', '#cbd5e1')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M8 6.5C8 4.8 9.2 4 9.8 5.4L10.6 7.5H13.4L14.2 5.4C14.8 4 16 4.8 16 6.5V10C17.4 10.9 18 12.4 18 14.2C18 17.5 15.5 19.5 12 19.5C8.5 19.5 6 17.5 6 14.2C6 12.4 6.6 10.9 8 10V6.5Z"
            fill="#1e293b"
          />
          <circle cx="9.8" cy="13.2" r="1.1" fill="white" />
          <circle cx="14.2" cy="13.2" r="1.1" fill="white" />
          <path d="M10.7 16C11.4 16.6 12.6 16.6 13.3 16" stroke="white" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </span>
    );
  }

  if (id === 'builtin_free') {
    return (
      <span style={badgeStyle('linear-gradient(135deg, #f5f3ff 0%, #ede9fe 100%)', '#c4b5fd')}>
        <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="5" width="17" height="14" rx="3" stroke="#7c3aed" strokeWidth="2" />
          <circle cx="9" cy="10" r="1.6" fill="#8b5cf6" />
          <path d="M5.5 16.5L10.5 12L13.8 15L16.2 12.8L19 16.5" stroke="#6d28d9" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  // 自定义供应商 / 通用网关图标
  return (
    <span
      style={badgeStyle(
        isBuiltin
          ? 'linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%)'
          : 'linear-gradient(135deg, #f0fdfa 0%, #ccfbf1 100%)',
        isBuiltin ? '#bae6fd' : '#99f6e4',
      )}
    >
      <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="6.5" cy="12" r="2.3" stroke="#0f766e" strokeWidth="2" />
        <circle cx="17.5" cy="7" r="2.3" stroke="#0f766e" strokeWidth="2" />
        <circle cx="17.5" cy="17" r="2.3" stroke="#0f766e" strokeWidth="2" />
        <path d="M8.7 11L15.3 8M8.7 13L15.3 16" stroke="#14b8a6" strokeWidth="1.9" strokeLinecap="round" />
      </svg>
    </span>
  );
}

function normalizeProviderItem(raw: ModelProviderItem): ModelProviderItem {
  const caps = Array.isArray(raw.capabilities)
    ? raw.capabilities.filter((c): c is ModelCapability => c === 'llm' || c === 'embedding' || c === 'image')
    : [];
  const rawModels = raw.models || { llm: [], embedding: [], image: [] };
  return {
    ...raw,
    api_base: raw.api_base || '',
    api_key_masked: raw.api_key_masked || '',
    llm_protocol: normalizeLlmProtocol(raw.llm_protocol),
    image_protocol: raw.image_protocol || '',
    capabilities: caps,
    models: {
      llm: Array.isArray(rawModels.llm) ? rawModels.llm.filter(Boolean) : [],
      embedding: Array.isArray(rawModels.embedding) ? rawModels.embedding.filter(Boolean) : [],
      image: Array.isArray(rawModels.image) ? rawModels.image.filter(Boolean) : [],
    },
    is_builtin: Boolean(raw.is_builtin),
    enabled: raw.enabled !== false,
    configured: Boolean(raw.configured),
    sort_order: typeof raw.sort_order === 'number' ? raw.sort_order : 100,
  };
}

interface ProviderEditorDraft {
  name: string;
  api_base: string;
  api_key: string;
  clear_api_key: boolean;
  llm_protocol: LlmProtocol;
  image_protocol: string;
  capabilities: ModelCapability[];
  enabled: boolean;
}

function createDraftFromProvider(p: ModelProviderItem): ProviderEditorDraft {
  return {
    name: p.name,
    api_base: p.api_base || '',
    api_key: '',
    clear_api_key: false,
    llm_protocol: normalizeLlmProtocol(p.llm_protocol),
    image_protocol: p.image_protocol || '',
    capabilities: [...p.capabilities],
    enabled: p.enabled,
  };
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

type AgentModel = AgentModelConfig;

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

  // Model Hub：统一供应商池 + 能力默认路由状态
  const [llmProtocols, setLlmProtocols] = useState<LlmProtocolInfo[]>(DEFAULT_LLM_PROTOCOLS);
  const [imageProtocols, setImageProtocols] = useState<ImageProtocolInfo[]>(DEFAULT_IMAGE_PROTOCOLS);
  const [hubProviders, setHubProviders] = useState<ModelProviderItem[]>([]);
  const [hubBindings, setHubBindings] = useState(EMPTY_BINDINGS);
  const [hubLoading, setHubLoading] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);
  const [tokenUsage, setTokenUsage] = useState<Record<string, unknown> | null>(null);
  const hubInitializedRef = useRef(false);
  const selectedProviderIdRef = useRef('');

  // 第一层：默认能力模型分配草稿
  const [llmBindDraft, setLlmBindDraft] = useState({ provider_id: '', model: '' });
  const [embBindDraft, setEmbBindDraft] = useState({ provider_id: '', model: '' });
  const [imgBindDraft, setImgBindDraft] = useState({
    provider_id: 'builtin_free',
    model: '',
    default_size: 'landscape_16_9',
    remove_watermark: true,
  });
  const [bindModelFilter, setBindModelFilter] = useState<Record<ModelCapability, string>>({
    llm: '',
    embedding: '',
    image: '',
  });
  const [bindTesting, setBindTesting] = useState<Record<ModelCapability, boolean>>({
    llm: false,
    embedding: false,
    image: false,
  });
  const [bindSaving, setBindSaving] = useState<Record<ModelCapability, boolean>>({
    llm: false,
    embedding: false,
    image: false,
  });
  const [bindFeedback, setBindFeedback] = useState<
    Record<ModelCapability, { success: boolean; message: string; imagePreviewUrl?: string } | null>
  >({
    llm: null,
    embedding: null,
    image: null,
  });

  // 第二层：供应商池详情编辑状态
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [isCreatingProvider, setIsCreatingProvider] = useState(false);
  const [providerDraft, setProviderDraft] = useState<ProviderEditorDraft>({
    name: '',
    api_base: '',
    api_key: '',
    clear_api_key: false,
    llm_protocol: 'openai',
    image_protocol: '',
    capabilities: ['llm'],
    enabled: true,
  });
  const [showProviderApiKey, setShowProviderApiKey] = useState(false);
  const [providerSaving, setProviderSaving] = useState(false);
  const [providerTogglingEnabled, setProviderTogglingEnabled] = useState(false);
  const [providerDeleting, setProviderDeleting] = useState(false);
  const [confirmDeleteProviderId, setConfirmDeleteProviderId] = useState('');
  const [providerFeedback, setProviderFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [fetchingProviderModels, setFetchingProviderModels] = useState(false);
  const [providerFetchFeedback, setProviderFetchFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [providerModelTab, setProviderModelTab] = useState<ModelCapability>('llm');
  const [providerModelFilter, setProviderModelFilter] = useState('');
  const [newCustomModelInput, setNewCustomModelInput] = useState('');
  const [mutatingModelList, setMutatingModelList] = useState(false);
  const [quickBindingKey, setQuickBindingKey] = useState('');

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

  const loadModelHub = useCallback(
    async (options?: {
      forceSyncBindings?: boolean;
      selectProviderId?: string;
      syncEditorDraft?: boolean;
    }) => {
      setHubLoading(true);
      setHubError(null);
      try {
        const res = await llmApi.getModelHub();
        const data = res.data;
        const nextLlmProtos =
          data.protocols?.llm && data.protocols.llm.length > 0
            ? data.protocols.llm
            : DEFAULT_LLM_PROTOCOLS;
        const nextImgProtos =
          data.protocols?.image && data.protocols.image.length > 0
            ? data.protocols.image
            : DEFAULT_IMAGE_PROTOCOLS;
        const nextProviders = Array.isArray(data.providers)
          ? data.providers.map(normalizeProviderItem)
          : [];
        const nextBindings = {
          llm: data.bindings?.llm || EMPTY_BINDINGS.llm,
          embedding: data.bindings?.embedding || EMPTY_BINDINGS.embedding,
          image: data.bindings?.image || EMPTY_BINDINGS.image,
        };

        setLlmProtocols(nextLlmProtos);
        setImageProtocols(nextImgProtos);
        setHubProviders(nextProviders);
        setHubBindings(nextBindings);

        if (options?.forceSyncBindings || !hubInitializedRef.current) {
          hubInitializedRef.current = true;
          setLlmBindDraft({
            provider_id: nextBindings.llm.provider_id || '',
            model: nextBindings.llm.model || '',
          });
          setEmbBindDraft({
            provider_id: nextBindings.embedding.provider_id || '',
            model: nextBindings.embedding.model || '',
          });
          setImgBindDraft({
            provider_id: nextBindings.image.provider_id || 'builtin_free',
            model: nextBindings.image.model || '',
            default_size: String(nextBindings.image.config?.default_size || 'landscape_16_9'),
            remove_watermark:
              typeof nextBindings.image.config?.remove_watermark === 'boolean'
                ? nextBindings.image.config.remove_watermark
                : true,
          });
        }

        const prevSelectedId = selectedProviderIdRef.current;
        const preferred =
          options?.selectProviderId !== undefined ? options.selectProviderId : prevSelectedId;
        let nextSelectedProvider: ModelProviderItem | null = null;
        if (preferred && nextProviders.some((p) => p.id === preferred)) {
          nextSelectedProvider = nextProviders.find((p) => p.id === preferred) || null;
        } else {
          nextSelectedProvider =
            nextProviders.find((p) => p.id === nextBindings.llm.provider_id) ||
            nextProviders.find((p) => p.id === 'siliconflow') ||
            nextProviders[0] ||
            null;
        }

        const nextSelectedId = nextSelectedProvider?.id || '';
        selectedProviderIdRef.current = nextSelectedId;
        setSelectedProviderId(nextSelectedId);

        if (
          nextSelectedProvider &&
          (options?.syncEditorDraft === true ||
            nextSelectedId !== prevSelectedId ||
            (options?.syncEditorDraft !== false && Boolean(options?.selectProviderId)))
        ) {
          setProviderDraft(createDraftFromProvider(nextSelectedProvider));
          setProviderModelTab((curTab) =>
            nextSelectedProvider!.capabilities.includes(curTab)
              ? curTab
              : (nextSelectedProvider!.capabilities[0] || 'llm'),
          );
        }
      } catch (e: unknown) {
        setHubError(getApiErrorMessage(e, '加载模型配置中心失败'));
      } finally {
        setHubLoading(false);
      }
    },
    [],
  );

  const loadData = useCallback(async (forceSync = false) => {
    try {
      const [, skillsRes, usageRes, agentsRes] = await Promise.allSettled([
        loadModelHub({ forceSyncBindings: forceSync, syncEditorDraft: forceSync }),
        skillApi.list(),
        llmApi.getUsage(),
        llmApi.listAgentModels(),
      ]);

      if (skillsRes.status === 'fulfilled') {
        setSkills(skillsRes.value.data.skills || []);
      }
      if (usageRes.status === 'fulfilled') {
        setTokenUsage(usageRes.value.data);
      }
      if (agentsRes.status === 'fulfilled') {
        const loadedAgents: AgentModel[] = (agentsRes.value.data.agents || []).map((a) => ({
          ...a,
          provider_id: a.provider_id || '',
        }));
        setAgents(loadedAgents);
        if (loadedAgents.length > 0) {
          setExpandedAgent((prev) => prev || loadedAgents[0].name);
        }
      }
    } catch (e) {
      console.error('加载配置失败', e);
    }
  }, [loadModelHub]);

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

  // ========== Model Hub 第一层：能力默认路由操作 ==========
  const handleSelectProviderInPool = (providerId: string) => {
    const target = hubProviders.find((p) => p.id === providerId);
    if (!target) return;
    // 防止重复点击当前已选中的同一供应商把未保存的草稿冲掉
    if (!isCreatingProvider && selectedProviderIdRef.current === target.id) {
      return;
    }
    setIsCreatingProvider(false);
    selectedProviderIdRef.current = target.id;
    setSelectedProviderId(target.id);
    setProviderDraft(createDraftFromProvider(target));
    setShowProviderApiKey(false);
    setConfirmDeleteProviderId('');
    setProviderFeedback(null);
    setProviderFetchFeedback(null);
    setProviderModelFilter('');
    setNewCustomModelInput('');
    setProviderModelTab((cur) => (target.capabilities.includes(cur) ? cur : (target.capabilities[0] || 'llm')));
  };

  const handleStartCreateProvider = () => {
    setIsCreatingProvider(true);
    setConfirmDeleteProviderId('');
    setProviderFeedback(null);
    setProviderFetchFeedback(null);
    setShowProviderApiKey(false);
    setProviderDraft({
      name: '',
      api_base: '',
      api_key: '',
      clear_api_key: false,
      llm_protocol: 'openai',
      image_protocol: '',
      capabilities: ['llm'],
      enabled: true,
    });
  };

  const handleBindingSelectionChange = (cap: ModelCapability, encodedValue: string) => {
    const { provider_id, model } = decodeBindingValue(encodedValue);
    if (cap === 'llm') {
      setLlmBindDraft({ provider_id, model });
    } else if (cap === 'embedding') {
      setEmbBindDraft({ provider_id, model });
    } else {
      setImgBindDraft((prev) => ({ ...prev, provider_id, model }));
    }
    setBindFeedback((prev) => ({ ...prev, [cap]: null }));
  };

  const handleTestBinding = async (cap: ModelCapability) => {
    const providerId =
      cap === 'llm' ? llmBindDraft.provider_id : cap === 'embedding' ? embBindDraft.provider_id : imgBindDraft.provider_id;
    const rawModel =
      cap === 'llm' ? llmBindDraft.model : cap === 'embedding' ? embBindDraft.model : imgBindDraft.model;
    const provider = hubProviders.find((p) => p.id === providerId);
    const isFree = cap === 'image' && isBuiltinFreeProvider(provider);

    if (!providerId) {
      setBindFeedback((prev) => ({ ...prev, [cap]: { success: false, message: '请先选择可用模型' } }));
      return;
    }
    if (cap !== 'image' && !rawModel.trim()) {
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: false, message: '请先选择可用模型' },
      }));
      return;
    }

    setBindTesting((prev) => ({ ...prev, [cap]: true }));
    setBindFeedback((prev) => ({ ...prev, [cap]: null }));
    try {
      const res = await llmApi.testModelBinding({
        capability: cap,
        provider_id: providerId,
        model: isFree ? '' : rawModel.trim(),
      });
      const data = res.data;
      if (data.success) {
        let message = data.message || '测试通过';
        if (cap === 'llm') {
          message = data.message || (data.response ? `连接成功：${data.response.slice(0, 60)}` : '对话连接测试成功');
        } else if (cap === 'embedding') {
          message =
            data.dimension !== undefined
              ? `向量化成功 · 向量维度 ${data.dimension}`
              : (data.message || '向量化测试成功');
        } else if (cap === 'image') {
          message = data.message || '生图测试成功';
        }
        const imagePreviewUrl =
          cap === 'image'
            ? data.image_url ||
              (data.base64
                ? data.base64.startsWith('data:')
                  ? data.base64
                  : `data:image/png;base64,${data.base64}`
                : undefined)
            : undefined;
        setBindFeedback((prev) => ({ ...prev, [cap]: { success: true, message, imagePreviewUrl } }));
      } else {
        setBindFeedback((prev) => ({
          ...prev,
          [cap]: { success: false, message: data.error || data.message || '测试失败' },
        }));
      }
    } catch (e: unknown) {
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: false, message: getApiErrorMessage(e, '测试失败') },
      }));
    } finally {
      setBindTesting((prev) => ({ ...prev, [cap]: false }));
    }
  };

  const handleSaveBinding = async (cap: ModelCapability) => {
    const providerId =
      cap === 'llm' ? llmBindDraft.provider_id : cap === 'embedding' ? embBindDraft.provider_id : imgBindDraft.provider_id;
    const rawModel =
      cap === 'llm' ? llmBindDraft.model : cap === 'embedding' ? embBindDraft.model : imgBindDraft.model;
    const provider = hubProviders.find((p) => p.id === providerId);
    const isFree = cap === 'image' && isBuiltinFreeProvider(provider);

    if (!providerId) {
      setBindFeedback((prev) => ({ ...prev, [cap]: { success: false, message: '请先选择可用模型' } }));
      return;
    }
    if (cap !== 'image' && !rawModel.trim()) {
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: false, message: '请先选择可用模型' },
      }));
      return;
    }

    setBindSaving((prev) => ({ ...prev, [cap]: true }));
    setBindFeedback((prev) => ({ ...prev, [cap]: null }));
    try {
      const payload =
        cap === 'image'
          ? {
              provider_id: providerId,
              model: isFree ? '' : rawModel.trim(),
              config: {
                default_size: imgBindDraft.default_size,
                remove_watermark: imgBindDraft.remove_watermark,
              },
            }
          : {
              provider_id: providerId,
              model: rawModel.trim(),
            };
      const res = await llmApi.updateModelBinding(cap, payload);
      if (res.data?.success === false) {
        setBindFeedback((prev) => ({
          ...prev,
          [cap]: { success: false, message: res.data.error || '保存失败' },
        }));
        return;
      }
      await loadModelHub({ forceSyncBindings: true });
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: true, message: '默认分配已保存并立即生效' },
      }));
    } catch (e: unknown) {
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: false, message: getApiErrorMessage(e, '保存失败') },
      }));
    } finally {
      setBindSaving((prev) => ({ ...prev, [cap]: false }));
    }
  };

  // ========== Model Hub 第二层：供应商 CRUD 与模型拉取 ==========
  const handleToggleProviderEnabled = async (nextEnabled: boolean) => {
    if (isCreatingProvider) {
      setProviderDraft((prev) => ({ ...prev, enabled: nextEnabled }));
      return;
    }
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId);
    if (!activeProvider || providerTogglingEnabled) return;

    const prevEnabled = activeProvider.enabled;
    setProviderTogglingEnabled(true);
    setProviderFeedback(null);
    // 乐观更新，避免切换瞬间闪烁
    setProviderDraft((prev) => ({ ...prev, enabled: nextEnabled }));
    setHubProviders((prev) =>
      prev.map((p) => (p.id === activeProvider.id ? { ...p, enabled: nextEnabled } : p)),
    );
    try {
      const res = await llmApi.updateModelProvider(activeProvider.id, { enabled: nextEnabled });
      if (res.data?.success === false) {
        throw new Error(res.data.error || '更新启用状态失败');
      }
      await loadModelHub({ selectProviderId: activeProvider.id, syncEditorDraft: false });
      setProviderFeedback({
        type: 'success',
        text: nextEnabled
          ? `已启用「${activeProvider.name}」，其可用模型已同步至上方分配列表`
          : `已停用「${activeProvider.name}」，上方可用模型列表已同步更新`,
      });
    } catch (e: unknown) {
      // 失败回滚
      setProviderDraft((prev) => ({ ...prev, enabled: prevEnabled }));
      setHubProviders((prev) =>
        prev.map((p) => (p.id === activeProvider.id ? { ...p, enabled: prevEnabled } : p)),
      );
      setProviderFeedback({
        type: 'error',
        text: getApiErrorMessage(e, '更新供应商启用状态失败'),
      });
    } finally {
      setProviderTogglingEnabled(false);
    }
  };
  const handleToggleProviderCapability = (cap: ModelCapability) => {
    setProviderDraft((prev) => {
      const exists = prev.capabilities.includes(cap);
      const nextCaps = exists ? prev.capabilities.filter((c) => c !== cap) : [...prev.capabilities, cap];
      let nextImageProtocol = prev.image_protocol;
      if (cap === 'image' && !exists && !nextImageProtocol) {
        nextImageProtocol = 'openai_image';
      }
      return { ...prev, capabilities: nextCaps, image_protocol: nextImageProtocol };
    });
  };

  const handleSaveProvider = async () => {
    setProviderFeedback(null);
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId) || null;
    if (providerDraft.capabilities.length === 0) {
      setProviderFeedback({ type: 'error', text: '请至少勾选一项支持的能力（对话 / 向量 / AI 配图）' });
      return;
    }
    if ((isCreatingProvider || !activeProvider?.is_builtin) && !providerDraft.name.trim()) {
      setProviderFeedback({ type: 'error', text: '请填写供应商名称' });
      return;
    }

    const resolvedImageProtocol = providerDraft.capabilities.includes('image')
      ? providerDraft.image_protocol || 'openai_image'
      : '';

    setProviderSaving(true);
    try {
      if (isCreatingProvider) {
        const res = await llmApi.createModelProvider({
          name: providerDraft.name.trim(),
          api_base: providerDraft.api_base.trim(),
          api_key: providerDraft.api_key.trim(),
          llm_protocol: providerDraft.llm_protocol,
          image_protocol: resolvedImageProtocol,
          capabilities: providerDraft.capabilities,
          enabled: providerDraft.enabled,
        });
        if (res.data?.success === false) {
          setProviderFeedback({ type: 'error', text: res.data.error || '创建供应商失败' });
          return;
        }
        const createdId = res.data.provider?.id;
        setIsCreatingProvider(false);
        await loadModelHub({ selectProviderId: createdId, syncEditorDraft: true });
        setProviderFeedback({
          type: 'success',
          text: '自定义供应商已创建！可点击下方「拉取并分类模型」同步可用模型。',
        });
      } else if (activeProvider) {
        const payload: UpdateModelProviderRequest = {
          ...(activeProvider.is_builtin ? {} : { name: providerDraft.name.trim() }),
          api_base: providerDraft.api_base.trim(),
          llm_protocol: providerDraft.llm_protocol,
          image_protocol: resolvedImageProtocol,
          capabilities: providerDraft.capabilities,
          enabled: providerDraft.enabled,
          ...(providerDraft.clear_api_key
            ? { clear_api_key: true, api_key: '' }
            : { api_key: providerDraft.api_key.trim() }),
        };
        const res = await llmApi.updateModelProvider(activeProvider.id, payload);
        if (res.data?.success === false) {
          setProviderFeedback({ type: 'error', text: res.data.error || '保存供应商配置失败' });
          return;
        }
        await loadModelHub({ selectProviderId: activeProvider.id, syncEditorDraft: true });
        setProviderFeedback({
          type: 'success',
          text: '供应商配置已保存，已同步更新上方能力路由状态',
        });
      }
    } catch (e: unknown) {
      setProviderFeedback({ type: 'error', text: getApiErrorMessage(e, '保存供应商配置失败') });
    } finally {
      setProviderSaving(false);
    }
  };

  const handleDeleteProvider = async (providerId: string) => {
    setProviderDeleting(true);
    setProviderFeedback(null);
    try {
      const res = await llmApi.deleteModelProvider(providerId);
      if (res.data?.success === false) {
        setProviderFeedback({ type: 'error', text: res.data.error || '删除失败' });
        return;
      }
      setConfirmDeleteProviderId('');
      await loadModelHub({ selectProviderId: '', syncEditorDraft: true });
      setProviderFeedback({ type: 'success', text: '自定义供应商已删除' });
    } catch (e: unknown) {
      setProviderFeedback({ type: 'error', text: getApiErrorMessage(e, '删除供应商失败') });
    } finally {
      setProviderDeleting(false);
    }
  };

  const handleFetchProviderModels = async () => {
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId);
    if (!activeProvider) return;
    setFetchingProviderModels(true);
    setProviderFetchFeedback(null);
    try {
      const res = await llmApi.fetchProviderModels(activeProvider.id, {
        api_base: providerDraft.api_base.trim() || undefined,
        api_key: providerDraft.api_key.trim() || undefined,
        llm_protocol: providerDraft.llm_protocol,
        kind: 'all',
      });
      if (!res.data.success) {
        setProviderFetchFeedback({
          type: 'error',
          text: res.data.error || '拉取模型列表失败，若中转站禁用 /models 可直接在下方手动添加模型 ID',
        });
        return;
      }
      const models = res.data.models || { llm: [], embedding: [], image: [] };
      await loadModelHub({ selectProviderId: activeProvider.id, syncEditorDraft: false });
      setProviderFetchFeedback({
        type: 'success',
        text: `已拉取 ${res.data.raw_total ?? (models.llm.length + models.embedding.length + models.image.length)} 个模型：对话 ${models.llm.length} · 向量 ${models.embedding.length} · 配图 ${models.image.length}`,
      });
    } catch (e: unknown) {
      setProviderFetchFeedback({
        type: 'error',
        text: getApiErrorMessage(e, '拉取模型列表失败，可手动添加自定义模型 ID'),
      });
    } finally {
      setFetchingProviderModels(false);
    }
  };

  const handleAddManualModelToProvider = async () => {
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId);
    const trimmed = newCustomModelInput.trim();
    if (!activeProvider || !trimmed) return;
    const currentList = activeProvider.models[providerModelTab] || [];
    if (currentList.includes(trimmed)) {
      setProviderFetchFeedback({ type: 'error', text: `「${trimmed}」已在当前分类列表中` });
      return;
    }
    setMutatingModelList(true);
    setProviderFetchFeedback(null);
    try {
      const updatedModels = {
        ...activeProvider.models,
        [providerModelTab]: [trimmed, ...currentList],
      };
      await llmApi.updateModelProvider(activeProvider.id, { models: updatedModels });
      setNewCustomModelInput('');
      await loadModelHub({ selectProviderId: activeProvider.id, syncEditorDraft: false });
      setProviderFetchFeedback({
        type: 'success',
        text: `已添加模型「${trimmed}」到${CAPABILITY_META[providerModelTab].shortLabel}分类`,
      });
    } catch (e: unknown) {
      setProviderFetchFeedback({ type: 'error', text: getApiErrorMessage(e, '添加模型失败') });
    } finally {
      setMutatingModelList(false);
    }
  };

  const handleRemoveModelFromProvider = async (cap: ModelCapability, modelId: string) => {
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId);
    if (!activeProvider) return;
    setMutatingModelList(true);
    try {
      const updatedModels = {
        ...activeProvider.models,
        [cap]: (activeProvider.models[cap] || []).filter((m) => m !== modelId),
      };
      await llmApi.updateModelProvider(activeProvider.id, { models: updatedModels });
      await loadModelHub({ selectProviderId: activeProvider.id, syncEditorDraft: false });
    } catch (e: unknown) {
      setProviderFetchFeedback({ type: 'error', text: getApiErrorMessage(e, '移除模型失败') });
    } finally {
      setMutatingModelList(false);
    }
  };

  const handleQuickBindModel = async (cap: ModelCapability, modelId: string) => {
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId);
    if (!activeProvider) return;
    if (!activeProvider.enabled) {
      setProviderFetchFeedback({ type: 'error', text: '该供应商已停用，请先启用并保存后再设为默认' });
      return;
    }
    if (!activeProvider.capabilities.includes(cap)) {
      setProviderFetchFeedback({
        type: 'error',
        text: `请先在上方勾选「${CAPABILITY_META[cap].label}」并保存供应商，再设为默认`,
      });
      return;
    }
    const key = `${cap}:${modelId}`;
    setQuickBindingKey(key);
    setProviderFetchFeedback(null);
    try {
      const payload =
        cap === 'image'
          ? {
              provider_id: activeProvider.id,
              model: modelId,
              config: {
                default_size: imgBindDraft.default_size || 'landscape_16_9',
                remove_watermark: imgBindDraft.remove_watermark,
              },
            }
          : {
              provider_id: activeProvider.id,
              model: modelId,
            };
      const res = await llmApi.updateModelBinding(cap, payload);
      if (res.data?.success === false) {
        setProviderFetchFeedback({ type: 'error', text: res.data.error || '设为默认失败' });
        return;
      }
      await loadModelHub({ forceSyncBindings: true, selectProviderId: activeProvider.id, syncEditorDraft: false });
      setProviderFetchFeedback({
        type: 'success',
        text: `已将 ${activeProvider.name} · ${modelId} 设为默认${CAPABILITY_META[cap].shortLabel}模型`,
      });
    } catch (e: unknown) {
      setProviderFetchFeedback({ type: 'error', text: getApiErrorMessage(e, '设为默认失败') });
    } finally {
      setQuickBindingKey('');
    }
  };

  const handleAgentChange = (name: string, field: string, value: unknown) => {
    setAgents(prev => prev.map(a => a.name === name ? { ...a, [field]: value } : a));
  };

  const handleAgentProviderChange = (agent: AgentModel, nextProviderId: string) => {
    const targetProviderId = nextProviderId || hubBindings.llm.provider_id;
    const targetProvider = hubProviders.find((p) => p.id === targetProviderId);
    const candidateModels = targetProvider?.models?.llm || [];
    const keepModel = !agent.model || candidateModels.includes(agent.model);
    setAgents((prev) =>
      prev.map((a) =>
        a.name === agent.name
          ? { ...a, provider_id: nextProviderId, model: keepModel ? a.model : '' }
          : a,
      ),
    );
    if (!keepModel && agentUseCustom === agent.name) {
      setAgentUseCustom('');
      setAgentCustomModel('');
    }
  };

  const handleSaveAgent = async (agent: AgentModel) => {
    setAgentsSaving(agent.name);
    setAgentsMessage(null);
    try {
      await llmApi.updateAgentModel(agent.name, {
        name: agent.name,
        display_name: agent.display_name,
        description: agent.description,
        provider_id: agent.provider_id || '',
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
      setAgents((res.data.agents || []).map((a) => ({ ...a, provider_id: a.provider_id || '' })));
      setAgentsMessage({ type: 'success', text: '已重置所有Agent配置为默认值' });
    } catch (e: unknown) {
      setAgentsMessage({ type: 'error', text: getApiErrorMessage(e, '重置失败') });
    } finally {
      setAgentsLoading(false);
    }
  };

  const [agentCustomModel, setAgentCustomModel] = useState('');
  const [agentUseCustom, setAgentUseCustom] = useState<string>('');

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
    const buildAvailableModelGroups = (cap: ModelCapability) => {
      const groups: Array<{
        provider: ModelProviderItem;
        items: Array<{ value: string; label: string; model: string }>;
      }> = [];
      for (const p of hubProviders) {
        if (!p.enabled || !p.capabilities.includes(cap)) continue;
        if (cap === 'image' && isBuiltinFreeProvider(p)) {
          groups.push({
            provider: p,
            items: [{ value: encodeBindingValue(p.id, ''), label: '内置免费体验服务（免 Key）', model: '' }],
          });
          continue;
        }
        if (!p.configured) continue;
        const modelList = Array.from(new Set((p.models?.[cap] || []).filter(Boolean)));
        if (modelList.length === 0) continue;
        groups.push({
          provider: p,
          items: modelList.map((m) => ({
            value: encodeBindingValue(p.id, m),
            label: m,
            model: m,
          })),
        });
      }
      return groups;
    };

    const renderBindingCard = (opts: {
      cap: ModelCapability;
      title: string;
      subtitle: string;
      icon: React.ReactNode;
      accent: string;
      accentBg: string;
      accentBorder: string;
      testLabel: string;
      providerId: string;
      modelValue: string;
      middleExtra?: React.ReactNode;
    }) => {
      const { cap } = opts;
      const allGroups = buildAvailableModelGroups(cap);
      const totalAvailableCount = allGroups.reduce((acc, g) => acc + g.items.length, 0);
      const keyword = bindModelFilter[cap].trim().toLowerCase();
      const filteredGroups = keyword
        ? allGroups
            .map((g) => {
              const providerMatch = g.provider.name.toLowerCase().includes(keyword);
              const matchedItems = providerMatch
                ? g.items
                : g.items.filter((item) => item.label.toLowerCase().includes(keyword));
              return { ...g, items: matchedItems };
            })
            .filter((g) => g.items.length > 0)
        : allGroups;
      const filteredItemCount = filteredGroups.reduce((acc, g) => acc + g.items.length, 0);

      const activeProvider = hubProviders.find((p) => p.id === opts.providerId) || null;
      const isFreeImg = cap === 'image' && isBuiltinFreeProvider(activeProvider);
      const hasMeaningfulSelection = Boolean(
        opts.providerId &&
          (isFreeImg || Boolean(opts.modelValue) || (cap === 'image' && Boolean(activeProvider?.configured))),
      );
      const selectedValue = hasMeaningfulSelection
        ? encodeBindingValue(opts.providerId, isFreeImg ? '' : opts.modelValue)
        : '';
      const currentInFiltered =
        Boolean(selectedValue) &&
        filteredGroups.some((g) => g.items.some((item) => item.value === selectedValue));
      const testingCap = bindTesting[cap];
      const savingCap = bindSaving[cap];
      const feedback = bindFeedback[cap];

      const currentFallbackLabel = (() => {
        if (!hasMeaningfulSelection) return '';
        const pName = activeProvider?.name || opts.providerId;
        if (isFreeImg) return `${pName} · 内置免费体验服务（当前）`;
        return opts.modelValue ? `${pName} · ${opts.modelValue}（当前）` : `${pName}（当前）`;
      })();

      const statusPill = (() => {
        if (!activeProvider || (cap !== 'image' && !opts.modelValue)) {
          return { text: '未配置', bg: '#f1f5f9', color: '#64748b', border: '#e2e8f0' };
        }
        if (isFreeImg && activeProvider.enabled) {
          return { text: '免 Key 体验', bg: '#f5f3ff', color: '#6d28d9', border: '#ddd6fe' };
        }
        if (activeProvider.enabled && activeProvider.configured) {
          return { text: '已配置', bg: '#ecfdf5', color: '#047857', border: '#a7f3d0' };
        }
        return { text: '未配置', bg: '#fffbeb', color: '#b45309', border: '#fde68a' };
      })();

      return (
        <div
          style={{
            background: 'var(--color-surface)',
            borderRadius: '12px',
            padding: '18px 20px',
            border: '1px solid var(--color-border)',
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            boxSizing: 'border-box',
          }}
        >
          {/* 卡片头部：三列严格同高单行对齐 */}
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
              minHeight: '42px',
              marginBottom: '14px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, flex: 1 }}>
              <div
                style={{
                  width: '34px',
                  height: '34px',
                  borderRadius: '9px',
                  background: opts.accentBg,
                  border: `1px solid ${opts.accentBorder}`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                {opts.icon}
              </div>
              <div style={{ minWidth: 0, flex: 1 }}>
                <h4
                  style={{
                    fontSize: '14px',
                    fontWeight: 600,
                    color: '#0f172a',
                    margin: 0,
                    lineHeight: '20px',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {opts.title}
                </h4>
                <p
                  style={{
                    fontSize: '11px',
                    color: 'var(--color-text-secondary)',
                    margin: '2px 0 0 0',
                    lineHeight: '16px',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                  title={opts.subtitle}
                >
                  {opts.subtitle}
                </p>
              </div>
            </div>
            <span
              style={{
                fontSize: '11px',
                padding: '2px 8px',
                borderRadius: '999px',
                background: statusPill.bg,
                color: statusPill.color,
                border: `1px solid ${statusPill.border}`,
                fontWeight: 500,
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              {statusPill.text}
            </span>
          </div>

          {/* 统一可用模型选择器：三列同 Y 轴起点 */}
          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                height: '20px',
                marginBottom: '6px',
                gap: '8px',
              }}
            >
              <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>
                可用模型
              </label>
              {totalAvailableCount > 0 && (
                <span
                  style={{
                    fontSize: '10px',
                    padding: '1px 7px',
                    borderRadius: '999px',
                    background: opts.accentBg,
                    color: opts.accent,
                    fontWeight: 500,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {keyword ? `${filteredItemCount}/${totalAvailableCount}` : `${totalAvailableCount} 个可选`}
                </span>
              )}
            </div>

            <select
              value={selectedValue}
              onChange={(e) => handleBindingSelectionChange(cap, e.target.value)}
              style={{
                width: '100%',
                height: '36px',
                padding: '0 10px',
                border: '1px solid var(--color-border)',
                borderRadius: '7px',
                fontSize: '13px',
                background: 'white',
                color: '#0f172a',
                boxSizing: 'border-box',
              }}
            >
              {!currentInFiltered && selectedValue && (
                <option value={selectedValue}>{currentFallbackLabel}</option>
              )}
              {!selectedValue && totalAvailableCount > 0 && filteredItemCount > 0 && (
                <option value="">请选择可用模型</option>
              )}
              {totalAvailableCount === 0 && !selectedValue && (
                <option value="">请先在下方配置供应商并拉取/添加模型</option>
              )}
              {totalAvailableCount > 0 && filteredItemCount === 0 && (
                <option value="" disabled>
                  无匹配「{bindModelFilter[cap]}」的模型
                </option>
              )}
              {filteredGroups.map((group) => (
                <optgroup key={group.provider.id} label={group.provider.name}>
                  {group.items.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          {/* 弹性中间辅助区：保证三列底部按钮严格同水平线 */}
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
              marginTop: '10px',
              marginBottom: '14px',
            }}
          >
            {totalAvailableCount > 5 && (
              <div style={{ position: 'relative' }}>
                <Search
                  size={12}
                  color="#94a3b8"
                  style={{
                    position: 'absolute',
                    left: '9px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    pointerEvents: 'none',
                  }}
                />
                <input
                  type="text"
                  value={bindModelFilter[cap]}
                  onChange={(e) => setBindModelFilter((prev) => ({ ...prev, [cap]: e.target.value }))}
                  placeholder={`按供应商或模型名筛选（${filteredItemCount}/${totalAvailableCount}）`}
                  style={{
                    width: '100%',
                    height: '30px',
                    padding: '0 8px 0 26px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '6px',
                    fontSize: '12px',
                    background: '#f8fafc',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
            )}

            {opts.middleExtra}
          </div>

          {/* 底部按钮行 + 反馈 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                onClick={() => void handleTestBinding(cap)}
                disabled={testingCap || savingCap}
                style={{
                  flex: 1,
                  height: '36px',
                  padding: '0 10px',
                  background: 'white',
                  color: opts.accent,
                  border: `1px solid ${opts.accentBorder}`,
                  borderRadius: '7px',
                  cursor: testingCap || savingCap ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '5px',
                }}
              >
                {testingCap ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : null}
                {testingCap ? '测试中...' : opts.testLabel}
              </button>
              <button
                type="button"
                onClick={() => void handleSaveBinding(cap)}
                disabled={savingCap || testingCap}
                style={{
                  flex: 1,
                  height: '36px',
                  padding: '0 10px',
                  background: savingCap ? '#94a3b8' : opts.accent,
                  color: 'white',
                  border: 'none',
                  borderRadius: '7px',
                  cursor: savingCap || testingCap ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '5px',
                }}
              >
                {savingCap ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={13} />}
                {savingCap ? '保存中...' : '保存'}
              </button>
            </div>

            {feedback && (
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: '7px',
                  background: feedback.success ? '#ecfdf5' : '#fef2f2',
                  border: `1px solid ${feedback.success ? '#a7f3d0' : '#fecaca'}`,
                  fontSize: '12px',
                  color: feedback.success ? '#047857' : '#dc2626',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '6px' }}>
                  {feedback.success ? (
                    <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                  ) : (
                    <XCircle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                  )}
                  <span style={{ wordBreak: 'break-word', lineHeight: 1.45 }}>{feedback.message}</span>
                </div>
                {feedback.imagePreviewUrl && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <img
                      src={feedback.imagePreviewUrl}
                      alt="测试生图预览"
                      style={{
                        width: '96px',
                        height: '64px',
                        objectFit: 'cover',
                        borderRadius: '6px',
                        border: '1px solid #a7f3d0',
                        background: 'white',
                      }}
                    />
                    <span style={{ fontSize: '11px', color: '#065f46' }}>生图通道正常，已返回测试样图</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      );
    };

    const selectedProvider = !isCreatingProvider
      ? hubProviders.find((p) => p.id === selectedProviderId) || null
      : null;
    const isEditingBuiltinFree =
      !isCreatingProvider &&
      Boolean(selectedProvider) &&
      isBuiltinFreeProvider(selectedProvider) &&
      providerDraft.capabilities.length === 1 &&
      providerDraft.capabilities[0] === 'image';
    const isEditingLocal =
      isLocalHostUrl(providerDraft.api_base) || (!isCreatingProvider && selectedProvider?.id === 'ollama');
    const activeLlmProtoInfo =
      llmProtocols.find((p) => p.id === providerDraft.llm_protocol) || DEFAULT_LLM_PROTOCOLS[0];

    const providerCategoryModels = selectedProvider?.models?.[providerModelTab] || [];
    const providerModelKeyword = providerModelFilter.trim().toLowerCase();
    const filteredProviderCategoryModels = providerModelKeyword
      ? providerCategoryModels.filter((m) => m.toLowerCase().includes(providerModelKeyword))
      : providerCategoryModels;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '22px' }}>
        {hubError && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#dc2626',
              fontSize: '13px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '10px',
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <AlertCircle size={15} /> {hubError}
            </span>
            <button
              type="button"
              onClick={() => void loadModelHub({ forceSyncBindings: true, syncEditorDraft: true })}
              style={{
                padding: '4px 10px',
                background: 'white',
                color: '#dc2626',
                border: '1px solid #fecaca',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '12px',
              }}
            >
              重试
            </button>
          </div>
        )}

        {/* 第一层：默认能力模型分配（3 列严格等高对齐卡片） */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px', gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Layers size={16} color="#2563eb" />
              <h3 style={{ fontSize: '15px', fontWeight: 600, color: '#0f172a', margin: 0 }}>默认能力模型分配</h3>
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                从下方已启用且已配置的供应商模型中直接指定默认模型
              </span>
            </div>
            <button
              type="button"
              onClick={() => void loadModelHub({ forceSyncBindings: false, syncEditorDraft: false })}
              disabled={hubLoading}
              style={{
                padding: '5px 10px',
                background: 'white',
                color: '#475569',
                border: '1px solid var(--color-border)',
                borderRadius: '6px',
                cursor: hubLoading ? 'not-allowed' : 'pointer',
                fontSize: '12px',
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                whiteSpace: 'nowrap',
              }}
            >
              <RefreshCw size={12} style={hubLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
              {hubLoading ? '刷新中...' : '刷新状态'}
            </button>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: '16px',
              alignItems: 'stretch',
            }}
          >
            {renderBindingCard({
              cap: 'llm',
              title: '对话大模型',
              subtitle: '招标解读、大纲、正文与合规审查',
              icon: <Cpu size={17} color="#2563eb" />,
              accent: '#2563eb',
              accentBg: '#eff6ff',
              accentBorder: '#bfdbfe',
              testLabel: '测试连接',
              providerId: llmBindDraft.provider_id,
              modelValue: llmBindDraft.model,
            })}

            {renderBindingCard({
              cap: 'embedding',
              title: '知识库向量',
              subtitle: '企业知识库文档向量化与 RAG 检索',
              icon: <Database size={17} color="#059669" />,
              accent: '#059669',
              accentBg: '#ecfdf5',
              accentBorder: '#a7f3d0',
              testLabel: '测试向量化',
              providerId: embBindDraft.provider_id,
              modelValue: embBindDraft.model,
              middleExtra: (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', marginTop: 'auto' }}>
                  <button
                    type="button"
                    onClick={() => navigate('/knowledge')}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: 0,
                      border: 'none',
                      background: 'none',
                      color: '#047857',
                      fontSize: '12px',
                      fontWeight: 500,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <BookOpen size={12} />
                    前往知识库
                    <ArrowRight size={11} />
                  </button>
                </div>
              ),
            })}

            {renderBindingCard({
              cap: 'image',
              title: 'AI 配图',
              subtitle: '正文章节自动插图与预览生图',
              icon: <ImageIcon size={17} color="#7c3aed" />,
              accent: '#7c3aed',
              accentBg: '#f5f3ff',
              accentBorder: '#ddd6fe',
              testLabel: '测试生图',
              providerId: imgBindDraft.provider_id,
              modelValue: imgBindDraft.model,
              middleExtra: (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    marginTop: 'auto',
                  }}
                >
                  <select
                    aria-label="默认配图尺寸"
                    value={imgBindDraft.default_size}
                    onChange={(e) => setImgBindDraft((prev) => ({ ...prev, default_size: e.target.value }))}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      height: '30px',
                      padding: '0 8px',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      fontSize: '12px',
                      background: 'white',
                      color: '#334155',
                    }}
                  >
                    {IMAGE_SIZE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      cursor: 'pointer',
                      fontSize: '12px',
                      color: '#334155',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={imgBindDraft.remove_watermark}
                      onChange={(e) => setImgBindDraft((prev) => ({ ...prev, remove_watermark: e.target.checked }))}
                      style={{ width: '14px', height: '14px', cursor: 'pointer' }}
                    />
                    自动去水印
                  </label>
                </div>
              ),
            })}
          </div>
        </div>

        {/* 第二层：模型供应商管理（左右分栏） */}
        <div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <KeyRound size={16} color="#2563eb" />
              <h3 style={{ fontSize: '15px', fontWeight: 600, color: '#0f172a', margin: 0 }}>模型供应商管理</h3>
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                统一管理各平台 API Key、协议与可用模型清单
              </span>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '290px 1fr', gap: '20px', alignItems: 'start' }}>
            {/* 左侧：供应商列表 + 添加自定义供应商 */}
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '16px',
                border: '1px solid var(--color-border)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                  供应商列表 ({hubProviders.length})
                </span>
                <button
                  type="button"
                  onClick={handleStartCreateProvider}
                  style={{
                    padding: '5px 10px',
                    background: isCreatingProvider ? '#1d4ed8' : 'var(--color-primary)',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  <Plus size={13} /> 添加自定义供应商
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '640px', overflowY: 'auto' }}>
                {hubProviders.map((p) => {
                  const isSelected = !isCreatingProvider && p.id === selectedProviderId;
                  const isBoundLlm = hubBindings.llm.provider_id === p.id;
                  const isBoundEmb = hubBindings.embedding.provider_id === p.id;
                  const isBoundImg = hubBindings.image.provider_id === p.id;
                  const dotColor = !p.enabled ? '#cbd5e1' : p.configured ? '#10b981' : '#94a3b8';

                  return (
                    <div
                      key={p.id}
                      onClick={() => handleSelectProviderInPool(p.id)}
                      style={{
                        padding: '10px 12px',
                        borderRadius: '8px',
                        cursor: 'pointer',
                        border: `1px solid ${isSelected ? 'var(--color-primary)' : 'var(--color-border)'}`,
                        background: isSelected ? '#eff6ff' : 'white',
                        opacity: p.enabled ? 1 : 0.65,
                        transition: 'all 0.15s',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                          <ProviderIcon providerId={p.id} isBuiltin={p.is_builtin} size={24} />
                          <span
                            style={{
                              fontSize: '13px',
                              fontWeight: 600,
                              color: '#0f172a',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {p.name}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
                          {!p.is_builtin && (
                            <span
                              style={{
                                fontSize: '10px',
                                padding: '1px 5px',
                                borderRadius: '4px',
                                background: '#f1f5f9',
                                color: '#475569',
                              }}
                            >
                              自定义
                            </span>
                          )}
                          {!p.enabled && (
                            <span
                              style={{
                                fontSize: '10px',
                                padding: '1px 5px',
                                borderRadius: '4px',
                                background: '#fef2f2',
                                color: '#dc2626',
                              }}
                            >
                              停用
                            </span>
                          )}
                          <span
                            title={!p.enabled ? '已停用' : p.configured ? '已配置' : '未配置 Key'}
                            style={{
                              width: '8px',
                              height: '8px',
                              borderRadius: '50%',
                              background: dotColor,
                              flexShrink: 0,
                            }}
                          />
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginTop: '7px', paddingLeft: '32px' }}>
                        {p.capabilities.map((cap) => {
                          const meta = CAPABILITY_META[cap];
                          const isDefaultBound =
                            (cap === 'llm' && isBoundLlm) ||
                            (cap === 'embedding' && isBoundEmb) ||
                            (cap === 'image' && isBoundImg);
                          return (
                            <span
                              key={cap}
                              style={{
                                fontSize: '10px',
                                padding: '1px 6px',
                                borderRadius: '999px',
                                background: isDefaultBound ? meta.activeBg : meta.bg,
                                color: isDefaultBound ? 'white' : meta.color,
                                border: `1px solid ${isDefaultBound ? meta.activeBg : meta.border}`,
                                fontWeight: isDefaultBound ? 600 : 500,
                              }}
                            >
                              {meta.shortLabel}
                              {isDefaultBound ? '·默认' : ''}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                {hubProviders.length === 0 && !hubLoading && (
                  <div style={{ padding: '24px 12px', textAlign: 'center', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    暂无供应商数据，请刷新或添加自定义供应商
                  </div>
                )}
              </div>
            </div>

            {/* 右侧：当前选中供应商详情编辑区 / 新建自定义供应商 */}
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '24px',
                border: '1px solid var(--color-border)',
              }}
            >
              {!isCreatingProvider && !selectedProvider ? (
                <div style={{ textAlign: 'center', padding: '56px 20px', color: 'var(--color-text-secondary)', fontSize: '13px' }}>
                  请从左侧选择一个供应商进行配置，或点击「添加自定义供应商」
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
                  {/* 顶部名称 + 启用开关 + 删除按钮 */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap', borderBottom: '1px solid #f1f5f9', paddingBottom: '14px' }}>
                    <div style={{ flex: 1, minWidth: '220px' }}>
                      {isCreatingProvider || !selectedProvider?.is_builtin ? (
                        <div>
                          <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '5px' }}>
                            {isCreatingProvider ? '新建自定义供应商名称' : '供应商名称'}
                          </label>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', maxWidth: '420px' }}>
                            <ProviderIcon
                              providerId={isCreatingProvider ? 'custom' : (selectedProvider?.id || 'custom')}
                              isBuiltin={false}
                              size={28}
                            />
                            <input
                              type="text"
                              value={providerDraft.name}
                              onChange={(e) => setProviderDraft((prev) => ({ ...prev, name: e.target.value }))}
                              placeholder="例如：公司自建中转站 / OpenRouter / NewAPI"
                              style={{
                                flex: 1,
                                padding: '8px 12px',
                                border: '1px solid var(--color-border)',
                                borderRadius: '7px',
                                fontSize: '14px',
                                fontWeight: 600,
                                boxSizing: 'border-box',
                              }}
                            />
                          </div>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <ProviderIcon providerId={selectedProvider.id} isBuiltin={true} size={32} />
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <h4 style={{ fontSize: '17px', fontWeight: 700, color: '#0f172a', margin: 0 }}>
                                {selectedProvider.name}
                              </h4>
                              <span
                                style={{
                                  fontSize: '11px',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  background: '#f1f5f9',
                                  color: '#475569',
                                  fontWeight: 500,
                                }}
                              >
                                内置预设
                              </span>
                              <code style={{ fontSize: '11px', color: '#64748b', background: '#f8fafc', padding: '1px 6px', borderRadius: '4px' }}>
                                {selectedProvider.id}
                              </code>
                            </div>
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                              {selectedProvider.configured ? '已就绪，可在上方「默认能力模型分配」中直接选用' : '填写 API Key 并保存后即可用于已勾选的能力'}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          cursor: providerTogglingEnabled ? 'wait' : 'pointer',
                          fontSize: '13px',
                          padding: '5px 10px',
                          borderRadius: '7px',
                          border: '1px solid var(--color-border)',
                          background: providerDraft.enabled ? '#ecfdf5' : '#f8fafc',
                          color: providerDraft.enabled ? '#047857' : '#64748b',
                          fontWeight: 500,
                          opacity: providerTogglingEnabled ? 0.7 : 1,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={providerDraft.enabled}
                          disabled={providerTogglingEnabled}
                          onChange={(e) => void handleToggleProviderEnabled(e.target.checked)}
                          style={{ width: '15px', height: '15px', cursor: providerTogglingEnabled ? 'wait' : 'pointer' }}
                        />
                        {providerTogglingEnabled ? '更新中...' : providerDraft.enabled ? '已启用' : '已停用'}
                      </label>

                      {isCreatingProvider && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsCreatingProvider(false);
                            if (selectedProviderId) {
                              const existing = hubProviders.find((p) => p.id === selectedProviderId);
                              if (existing) {
                                setProviderDraft(createDraftFromProvider(existing));
                                setProviderModelTab((cur) =>
                                  existing.capabilities.includes(cur) ? cur : (existing.capabilities[0] || 'llm'),
                                );
                              }
                            }
                          }}
                          style={{
                            padding: '6px 12px',
                            background: '#f1f5f9',
                            color: '#475569',
                            border: '1px solid var(--color-border)',
                            borderRadius: '7px',
                            cursor: 'pointer',
                            fontSize: '12px',
                          }}
                        >
                          取消新建
                        </button>
                      )}

                      {!isCreatingProvider && selectedProvider && !selectedProvider.is_builtin && (
                        confirmDeleteProviderId === selectedProvider.id ? (
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <button
                              type="button"
                              onClick={() => void handleDeleteProvider(selectedProvider.id)}
                              disabled={providerDeleting}
                              style={{
                                padding: '6px 10px',
                                background: '#dc2626',
                                color: 'white',
                                border: 'none',
                                borderRadius: '6px',
                                cursor: providerDeleting ? 'not-allowed' : 'pointer',
                                fontSize: '12px',
                                fontWeight: 500,
                              }}
                            >
                              {providerDeleting ? '删除中...' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteProviderId('')}
                              style={{
                                padding: '6px 10px',
                                background: '#f1f5f9',
                                color: '#64748b',
                                border: '1px solid var(--color-border)',
                                borderRadius: '6px',
                                cursor: 'pointer',
                                fontSize: '12px',
                              }}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteProviderId(selectedProvider.id)}
                            style={{
                              padding: '6px 10px',
                              background: '#fef2f2',
                              color: '#dc2626',
                              border: '1px solid #fecaca',
                              borderRadius: '7px',
                              cursor: 'pointer',
                              fontSize: '12px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                            }}
                          >
                            <Trash2 size={13} /> 删除
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {/* 支持的能力多选 + 对应协议选择 */}
                  <div>
                    <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', fontWeight: 500, display: 'block', marginBottom: '8px' }}>
                      支持的能力（勾选后该供应商可出现在对应能力的默认路由中）
                    </label>
                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                      {(['llm', 'embedding', 'image'] as ModelCapability[]).map((cap) => {
                        const checked = providerDraft.capabilities.includes(cap);
                        const meta = CAPABILITY_META[cap];
                        return (
                          <label
                            key={cap}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '7px',
                              padding: '7px 12px',
                              borderRadius: '8px',
                              cursor: 'pointer',
                              fontSize: '13px',
                              fontWeight: checked ? 600 : 500,
                              border: `1.5px solid ${checked ? meta.activeBg : 'var(--color-border)'}`,
                              background: checked ? meta.bg : '#f8fafc',
                              color: checked ? meta.color : '#475569',
                              userSelect: 'none',
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => handleToggleProviderCapability(cap)}
                              style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                            />
                            {meta.label}
                          </label>
                        );
                      })}
                    </div>

                    {/* 协议选择器：按已选能力条件展示 */}
                    {(providerDraft.capabilities.includes('llm') || providerDraft.capabilities.includes('image')) && (
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns:
                            providerDraft.capabilities.includes('llm') && providerDraft.capabilities.includes('image')
                              ? '1fr 1fr'
                              : '1fr',
                          gap: '12px',
                          marginTop: '12px',
                        }}
                      >
                        {providerDraft.capabilities.includes('llm') && (
                          <div>
                            <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '5px' }}>
                              对话接口协议（LLM Protocol）
                            </label>
                            <select
                              value={providerDraft.llm_protocol}
                              onChange={(e) =>
                                setProviderDraft((prev) => ({
                                  ...prev,
                                  llm_protocol: normalizeLlmProtocol(e.target.value),
                                }))
                              }
                              style={{
                                width: '100%',
                                padding: '8px 10px',
                                border: '1px solid var(--color-border)',
                                borderRadius: '7px',
                                fontSize: '13px',
                                background: 'white',
                              }}
                            >
                              {llmProtocols.map((proto) => (
                                <option key={proto.id} value={proto.id}>
                                  {proto.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}

                        {providerDraft.capabilities.includes('image') && (
                          <div>
                            <label style={{ fontSize: '12px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '5px' }}>
                              配图接口协议（Image Protocol）
                            </label>
                            <select
                              value={providerDraft.image_protocol || 'openai_image'}
                              onChange={(e) =>
                                setProviderDraft((prev) => ({
                                  ...prev,
                                  image_protocol: e.target.value,
                                }))
                              }
                              style={{
                                width: '100%',
                                padding: '8px 10px',
                                border: '1px solid var(--color-border)',
                                borderRadius: '7px',
                                fontSize: '13px',
                                background: 'white',
                              }}
                            >
                              {imageProtocols.map((proto) => (
                                <option key={proto.id} value={proto.id}>
                                  {proto.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 统一连接凭据：API Base URL + API Key（两列纯标签齐平，状态徽章与清空移至输入框下方） */}
                  {isEditingBuiltinFree ? (
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: '8px',
                        background: '#f5f3ff',
                        border: '1px solid #ddd6fe',
                        fontSize: '13px',
                        color: '#5b21b6',
                      }}
                    >
                      内置免费配图服务无需填写 API Base URL 与 API Key，可直接在上方「AI 配图」卡片中选用并测试生图。
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', alignItems: 'start' }}>
                      <div>
                        <label
                          style={{
                            fontSize: '12px',
                            lineHeight: '18px',
                            color: 'var(--color-text-secondary)',
                            display: 'block',
                            marginBottom: '6px',
                            fontWeight: 500,
                          }}
                        >
                          API Base URL
                        </label>
                        <input
                          type="text"
                          value={providerDraft.api_base}
                          onChange={(e) => setProviderDraft((prev) => ({ ...prev, api_base: e.target.value }))}
                          placeholder={activeLlmProtoInfo.default_base || 'https://api.openai.com/v1'}
                          style={{
                            width: '100%',
                            height: '38px',
                            padding: '0 12px',
                            border: '1px solid var(--color-border)',
                            borderRadius: '7px',
                            fontSize: '13px',
                            boxSizing: 'border-box',
                          }}
                        />
                      </div>

                      <div>
                        <label
                          style={{
                            fontSize: '12px',
                            lineHeight: '18px',
                            color: 'var(--color-text-secondary)',
                            display: 'block',
                            marginBottom: '6px',
                            fontWeight: 500,
                          }}
                        >
                          API Key
                        </label>
                        <div style={{ position: 'relative' }}>
                          <input
                            type={showProviderApiKey ? 'text' : 'password'}
                            value={providerDraft.api_key}
                            onChange={(e) => {
                              const val = e.target.value;
                              setProviderDraft((prev) => ({
                                ...prev,
                                api_key: val,
                                clear_api_key: val ? false : prev.clear_api_key,
                              }));
                            }}
                            placeholder={
                              isEditingLocal
                                ? '本机 Ollama 服务通常无需填写 API Key'
                                : !isCreatingProvider && selectedProvider?.has_api_key && !providerDraft.clear_api_key
                                ? `已保存 (${selectedProvider.api_key_masked || '******'})，留空则保留已有密钥`
                                : providerDraft.llm_protocol === 'anthropic'
                                ? 'sk-ant-...'
                                : 'sk-...'
                            }
                            style={{
                              width: '100%',
                              height: '38px',
                              padding: '0 34px 0 12px',
                              border: '1px solid var(--color-border)',
                              borderRadius: '7px',
                              fontSize: '13px',
                              boxSizing: 'border-box',
                            }}
                          />
                          <button
                            type="button"
                            onClick={() => setShowProviderApiKey((prev) => !prev)}
                            title={showProviderApiKey ? '隐藏密钥' : '显示输入'}
                            style={{
                              position: 'absolute',
                              right: '8px',
                              top: '50%',
                              transform: 'translateY(-50%)',
                              background: 'none',
                              border: 'none',
                              color: '#94a3b8',
                              cursor: 'pointer',
                              padding: '2px',
                              display: 'flex',
                            }}
                          >
                            {showProviderApiKey ? <EyeOff size={15} /> : <Eye size={15} />}
                          </button>
                        </div>

                        {/* API Key 下方单行状态与操作栏 */}
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginTop: '6px',
                            minHeight: '20px',
                            gap: '8px',
                          }}
                        >
                          {!isCreatingProvider && selectedProvider?.has_api_key && !providerDraft.clear_api_key ? (
                            <>
                              <span
                                style={{
                                  fontSize: '11px',
                                  padding: '1px 8px',
                                  borderRadius: '999px',
                                  background: '#ecfdf5',
                                  color: '#047857',
                                  fontWeight: 500,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                已配置 {selectedProvider.api_key_masked ? `(${selectedProvider.api_key_masked})` : ''}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setProviderDraft((prev) => ({ ...prev, api_key: '', clear_api_key: true }))
                                }
                                style={{
                                  fontSize: '11px',
                                  color: '#dc2626',
                                  background: 'none',
                                  border: 'none',
                                  cursor: 'pointer',
                                  padding: 0,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                清空密钥
                              </button>
                            </>
                          ) : providerDraft.clear_api_key ? (
                            <>
                              <span
                                style={{
                                  fontSize: '11px',
                                  padding: '1px 8px',
                                  borderRadius: '999px',
                                  background: '#fffbeb',
                                  color: '#b45309',
                                  fontWeight: 500,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                保存后将清空已保存密钥
                              </span>
                              <button
                                type="button"
                                onClick={() => setProviderDraft((prev) => ({ ...prev, clear_api_key: false }))}
                                style={{
                                  fontSize: '11px',
                                  color: 'var(--color-primary)',
                                  background: 'none',
                                  border: 'none',
                                  cursor: 'pointer',
                                  padding: 0,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                撤销
                              </button>
                            </>
                          ) : isEditingLocal ? (
                            <span style={{ fontSize: '11px', color: '#64748b' }}>本机服务通常无需密钥</span>
                          ) : (
                            <span style={{ fontSize: '11px', color: '#94a3b8' }}>填写一次即可复用于该供应商勾选的全部能力</span>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 保存供应商按钮 + 状态反馈 */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => void handleSaveProvider()}
                      disabled={providerSaving}
                      style={{
                        padding: '9px 18px',
                        background: providerSaving ? '#94a3b8' : '#059669',
                        color: 'white',
                        border: 'none',
                        borderRadius: '7px',
                        cursor: providerSaving ? 'not-allowed' : 'pointer',
                        fontSize: '13px',
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      {providerSaving ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={14} />}
                      {providerSaving
                        ? '保存中...'
                        : isCreatingProvider
                        ? '创建自定义供应商'
                        : '保存供应商配置'}
                    </button>

                    {providerFeedback && (
                      <div
                        style={{
                          flex: 1,
                          minWidth: '220px',
                          padding: '7px 12px',
                          borderRadius: '7px',
                          fontSize: '12px',
                          background: providerFeedback.type === 'success' ? '#ecfdf5' : '#fef2f2',
                          border: `1px solid ${providerFeedback.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
                          color: providerFeedback.type === 'success' ? '#047857' : '#dc2626',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                        }}
                      >
                        {providerFeedback.type === 'success' ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                        <span>{providerFeedback.text}</span>
                      </div>
                    )}
                  </div>

                  {/* 模型拉取与分类展示区（仅编辑已有非内置免费供应商时显示） */}
                  {!isCreatingProvider && selectedProvider && !isEditingBuiltinFree && (
                    <div
                      style={{
                        borderTop: '1px solid var(--color-border)',
                        paddingTop: '16px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <div>
                          <div style={{ fontSize: '14px', fontWeight: 600, color: '#0f172a' }}>
                            模型清单（按能力分类管理）
                          </div>
                          <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                            一键拉取远端 /models 并自动归类至对话 / 向量 / 配图，也可手动添加并直接设为默认
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleFetchProviderModels()}
                          disabled={fetchingProviderModels}
                          style={{
                            padding: '8px 14px',
                            background: fetchingProviderModels ? '#93c5fd' : '#2563eb',
                            color: 'white',
                            border: 'none',
                            borderRadius: '7px',
                            cursor: fetchingProviderModels ? 'not-allowed' : 'pointer',
                            fontSize: '12px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <RefreshCw size={13} style={fetchingProviderModels ? { animation: 'spin 1s linear infinite' } : undefined} />
                          {fetchingProviderModels ? '拉取并分类中...' : '拉取并分类模型'}
                        </button>
                      </div>

                      {providerFetchFeedback && (
                        <div
                          style={{
                            padding: '8px 12px',
                            borderRadius: '7px',
                            fontSize: '12px',
                            background: providerFetchFeedback.type === 'success' ? '#eff6ff' : '#fef2f2',
                            border: `1px solid ${providerFetchFeedback.type === 'success' ? '#bfdbfe' : '#fecaca'}`,
                            color: providerFetchFeedback.type === 'success' ? '#1e40af' : '#dc2626',
                          }}
                        >
                          {providerFetchFeedback.text}
                        </div>
                      )}

                      {/* 分类子标签页：对话 / 向量 / 配图 */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          {(['llm', 'embedding', 'image'] as ModelCapability[]).map((cap) => {
                            const active = providerModelTab === cap;
                            const meta = CAPABILITY_META[cap];
                            const count = (selectedProvider.models[cap] || []).length;
                            return (
                              <button
                                key={cap}
                                type="button"
                                onClick={() => {
                                  setProviderModelTab(cap);
                                  setProviderModelFilter('');
                                }}
                                style={{
                                  padding: '5px 12px',
                                  borderRadius: '999px',
                                  fontSize: '12px',
                                  fontWeight: active ? 600 : 500,
                                  cursor: 'pointer',
                                  border: `1px solid ${active ? meta.activeBg : 'var(--color-border)'}`,
                                  background: active ? meta.activeBg : 'white',
                                  color: active ? 'white' : '#475569',
                                }}
                              >
                                {meta.shortLabel} ({count})
                              </button>
                            );
                          })}
                        </div>

                        <div style={{ position: 'relative', minWidth: '180px', flex: '0 1 240px' }}>
                          <Search
                            size={12}
                            color="#94a3b8"
                            style={{ position: 'absolute', left: '9px', top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
                          />
                          <input
                            type="text"
                            value={providerModelFilter}
                            onChange={(e) => setProviderModelFilter(e.target.value)}
                            placeholder={`筛选${CAPABILITY_META[providerModelTab].shortLabel}模型...`}
                            style={{
                              width: '100%',
                              padding: '5px 10px 5px 27px',
                              border: '1px solid var(--color-border)',
                              borderRadius: '6px',
                              fontSize: '12px',
                              background: '#f8fafc',
                              boxSizing: 'border-box',
                            }}
                          />
                        </div>
                      </div>

                      {/* 手动添加自定义模型 ID 到当前分类 */}
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <input
                          type="text"
                          value={newCustomModelInput}
                          onChange={(e) => setNewCustomModelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleAddManualModelToProvider();
                            }
                          }}
                          placeholder={`手动添加自定义模型 ID 到「${CAPABILITY_META[providerModelTab].shortLabel}」分类`}
                          style={{
                            flex: 1,
                            padding: '7px 11px',
                            border: '1px solid var(--color-border)',
                            borderRadius: '7px',
                            fontSize: '12px',
                            boxSizing: 'border-box',
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => void handleAddManualModelToProvider()}
                          disabled={mutatingModelList || !newCustomModelInput.trim()}
                          style={{
                            padding: '7px 12px',
                            background: mutatingModelList || !newCustomModelInput.trim() ? '#e2e8f0' : '#0f172a',
                            color: mutatingModelList || !newCustomModelInput.trim() ? '#94a3b8' : 'white',
                            border: 'none',
                            borderRadius: '7px',
                            cursor: mutatingModelList || !newCustomModelInput.trim() ? 'not-allowed' : 'pointer',
                            fontSize: '12px',
                            fontWeight: 500,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Plus size={13} /> 添加模型
                        </button>
                      </div>

                      {/* 模型列表 */}
                      {filteredProviderCategoryModels.length > 0 ? (
                        <div
                          style={{
                            maxHeight: '250px',
                            overflowY: 'auto',
                            border: '1px solid var(--color-border)',
                            borderRadius: '8px',
                            background: '#f8fafc',
                            padding: '6px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                          }}
                        >
                          {filteredProviderCategoryModels.map((modelId) => {
                            const currentBinding = hubBindings[providerModelTab];
                            const isCurrentDefault =
                              currentBinding.provider_id === selectedProvider.id && currentBinding.model === modelId;
                            const isBindingThis = quickBindingKey === `${providerModelTab}:${modelId}`;
                            const capMeta = CAPABILITY_META[providerModelTab];

                            return (
                              <div
                                key={modelId}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '8px',
                                  padding: '6px 10px',
                                  borderRadius: '6px',
                                  background: 'white',
                                  border: `1px solid ${isCurrentDefault ? capMeta.border : '#eef2f6'}`,
                                }}
                              >
                                <code
                                  style={{
                                    fontSize: '12px',
                                    color: '#0f172a',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis',
                                    whiteSpace: 'nowrap',
                                    flex: 1,
                                    minWidth: 0,
                                  }}
                                  title={modelId}
                                >
                                  {modelId}
                                </code>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                                  {isCurrentDefault ? (
                                    <span
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '3px',
                                        fontSize: '11px',
                                        padding: '2px 8px',
                                        borderRadius: '999px',
                                        background: capMeta.bg,
                                        color: capMeta.color,
                                        border: `1px solid ${capMeta.border}`,
                                        fontWeight: 600,
                                      }}
                                    >
                                      <Check size={11} /> 当前默认
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => void handleQuickBindModel(providerModelTab, modelId)}
                                      disabled={Boolean(quickBindingKey)}
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '3px',
                                        padding: '2px 8px',
                                        borderRadius: '6px',
                                        border: `1px solid ${capMeta.border}`,
                                        background: 'white',
                                        color: capMeta.color,
                                        fontSize: '11px',
                                        fontWeight: 500,
                                        cursor: quickBindingKey ? 'not-allowed' : 'pointer',
                                      }}
                                    >
                                      <Star size={10} />
                                      {isBindingThis ? '设置中...' : '设为默认'}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    title="从列表移除"
                                    onClick={() => void handleRemoveModelFromProvider(providerModelTab, modelId)}
                                    disabled={mutatingModelList}
                                    style={{
                                      background: 'none',
                                      border: 'none',
                                      color: '#94a3b8',
                                      cursor: 'pointer',
                                      padding: '2px',
                                      display: 'flex',
                                    }}
                                  >
                                    <X size={13} />
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div
                          style={{
                            padding: '22px 12px',
                            textAlign: 'center',
                            background: '#f8fafc',
                            border: '1px dashed var(--color-border)',
                            borderRadius: '8px',
                            fontSize: '12px',
                            color: 'var(--color-text-secondary)',
                          }}
                        >
                          {providerCategoryModels.length === 0
                            ? `暂无${CAPABILITY_META[providerModelTab].shortLabel}模型，可点击右上角「拉取并分类模型」或在上方手动添加`
                            : `未找到包含「${providerModelFilter}」的${CAPABILITY_META[providerModelTab].shortLabel}模型`}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 底部折叠展示：Token 使用统计 */}
        {tokenUsage && (
          <details
            style={{
              background: 'var(--color-surface)',
              borderRadius: '12px',
              padding: '14px 20px',
              border: '1px solid var(--color-border)',
            }}
          >
            <summary
              style={{
                fontSize: '13px',
                fontWeight: 600,
                color: 'var(--color-text-secondary)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              Token 使用统计
            </summary>
            <pre
              style={{
                fontSize: '12px',
                margin: '12px 0 0 0',
                padding: '12px',
                background: '#f8fafc',
                borderRadius: '8px',
                overflow: 'auto',
              }}
            >
              {JSON.stringify(tokenUsage, null, 2)}
            </pre>
          </details>
        )}
      </div>
    );
  };

  const renderAgentsTab = () => {
    const defaultLlmProvider = hubProviders.find((p) => p.id === hubBindings.llm.provider_id) || null;
    const defaultLlmModel = hubBindings.llm.model || '';
    const llmProviders = hubProviders.filter((p) => p.enabled && p.capabilities.includes('llm'));

    return (
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
          <div>
            <h3 style={{ fontSize: '16px', fontWeight: 600 }}>多智能体模型配置</h3>
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
              为不同环节的 Agent 单独指定供应商与对话模型，或留空以跟随全局默认对话配置
            </p>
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
              {agents.map(agent => {
                const agentProvider = agent.provider_id
                  ? hubProviders.find((p) => p.id === agent.provider_id)
                  : null;
                return (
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
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '2px', paddingLeft: '19px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {agentProvider ? `${agentProvider.name} · ` : ''}
                      {agent.model || '跟随全局默认模型'}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div style={{ background: 'var(--color-surface)', borderRadius: '12px', padding: '24px', border: '1px solid var(--color-border)' }}>
            {agents.filter(a => a.name === expandedAgent).map(agent => {
              const selectedAgentProviderId = agent.provider_id || '';
              const effectiveProvider = selectedAgentProviderId
                ? hubProviders.find((p) => p.id === selectedAgentProviderId) || null
                : defaultLlmProvider;
              const providerModels = effectiveProvider?.models?.llm || [];
              const agentModelInList = !agent.model || providerModels.includes(agent.model);
              const providerOptions =
                selectedAgentProviderId && !llmProviders.some((p) => p.id === selectedAgentProviderId)
                  ? [...llmProviders, ...(effectiveProvider ? [effectiveProvider] : [])]
                  : llmProviders;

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
                      <label style={{ fontSize: '13px', color: 'var(--color-text-secondary)', display: 'block', marginBottom: '6px' }}>
                        供应商
                      </label>
                      <select
                        value={selectedAgentProviderId}
                        onChange={(e) => handleAgentProviderChange(agent, e.target.value)}
                        style={{ width: '100%', padding: '8px 12px', border: '1px solid var(--color-border)', borderRadius: '6px', fontSize: '14px', background: 'white' }}
                      >
                        <option value="">
                          跟随全局默认对话供应商{defaultLlmProvider ? `（${defaultLlmProvider.name}）` : ''}
                        </option>
                        {providerOptions.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}{p.configured ? '' : '（未配置 Key）'}
                          </option>
                        ))}
                      </select>
                      <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px' }}>
                        {selectedAgentProviderId
                          ? `将使用「${effectiveProvider?.name || selectedAgentProviderId}」的接口与密钥`
                          : '留空时自动跟随「模型配置」中绑定的默认对话供应商'}
                      </div>
                    </div>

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
                            placeholder="输入该供应商支持的完整模型 ID（留空则跟随默认）"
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
                            {selectedAgentProviderId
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

                      <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                        <span>
                          当前: <code style={{ background: '#f1f5f9', padding: '1px 4px', borderRadius: '3px', color: '#334155' }}>{agent.model || '跟随默认'}</code>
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
                        {providerModels.length === 0 && (
                          <button
                            type="button"
                            onClick={() => handleSelectTab('llm')}
                            style={{ fontSize: '11px', color: 'var(--color-primary)', background: 'none', border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline' }}
                          >
                            前往「模型配置」拉取该供应商模型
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

                    <div style={{ gridColumn: '1 / -1' }}>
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
  };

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
            ? '多智能体模型配置、供应商池与对话/向量/AI配图模型配置、服务连接、权限管理、Skill管理'
            : '多智能体模型配置、供应商池与对话/向量/AI配图模型配置、服务连接、Skill管理'}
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
