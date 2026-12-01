import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Loader2,
  CheckCircle2,
  XCircle,
  Bot,
  Save,
  RotateCcw,
  ChevronDown,
  ChevronUp,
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
  Zap,
  SlidersHorizontal,
  Copy,
  ExternalLink,
  Globe,
  BarChart3,
  Clock,
  Sparkles,
} from 'lucide-react';
import {
  llmApi,
  skillApi,
  formatApi,
  rbacApi,
  authApi,
  checkHealth,
  formatDbType,
  getApiBase,
  getApiErrorMessage,
  inferLocalPortFromBase,
  isElectronApp,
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
  type ModelProviderModels,
  type ModelUsageModelItem,
  type ModelUsageRecentCallItem,
  type ModelUsageReportResponse,
  type SkillSummary,
  type UpdateModelProviderRequest,
} from '../services/api';
import { DEFAULT_LOCAL_USER, useAppStore } from '../stores/appStore';
import {
  ADMIN_PERMISSION_META,
  SYSTEM_ROLES,
  SYSTEM_ROLE_META,
  getDefaultSettingsTab,
  getPermissionCategoryMeta,
  getRoleDisplayLabel,
  getSettingsTabAccess,
  hasAnyPermission,
  resolveSettingsTabParam,
  type AdminPermissionCode,
  type SettingsTabKey,
} from '../utils/permissions';
import {
  usePreferencesStore,
  type DefaultGenMode,
} from '../stores/preferencesStore';
import { useResponsive } from '../hooks/useResponsive';
import SearchableModelSelect, { type ModelOptionGroup } from '../components/common/SearchableModelSelect';
import Tooltip from '../components/common/Tooltip';
import StyleTemplateSettingsPanel from '../components/settings/StyleTemplateSettingsPanel';
import AgentSkillSettingsPanel, {
  type AgentSkillPanelView,
} from '../components/settings/AgentSkillSettingsPanel';

type SettingsTab = SettingsTabKey;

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
    label: '对话写作模型',
    shortLabel: '对话',
    bg: '#eff6ff',
    color: '#1d4ed8',
    border: '#bfdbfe',
    activeBg: '#2563eb',
  },
  embedding: {
    label: '知识库检索模型',
    shortLabel: '知识库检索',
    bg: '#ecfdf5',
    color: '#047857',
    border: '#a7f3d0',
    activeBg: '#059669',
  },
  image: {
    label: 'AI 配图模型',
    shortLabel: 'AI 配图',
    bg: '#f5f3ff',
    color: '#6d28d9',
    border: '#ddd6fe',
    activeBg: '#7c3aed',
  },
};

const BUILTIN_PROVIDER_GUIDES: Record<
  string,
  { tagline: string; keyUrl: string; keyUrlLabel: string; preferredLlmKeywords: string[]; preferredEmbKeywords: string[] }
> = {
  siliconflow: {
    tagline: '一站式模型平台：配置 1 个密钥即可同时用于写标对话、知识库检索与 AI 配图（推荐）',
    keyUrl: 'https://cloud.siliconflow.cn/account/ak',
    keyUrlLabel: '前往硅基流动获取密钥',
    preferredLlmKeywords: ['deepseek-v3', 'deepseek-ai/deepseek-v3', 'qwen2.5-72b', 'qwen3', 'deepseek'],
    preferredEmbKeywords: ['bge-m3', 'bge-large-zh', 'embed'],
  },
  deepseek: {
    tagline: 'DeepSeek 官方平台：中文长文撰写与招投标逻辑推理性价比极高',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyUrlLabel: '前往 DeepSeek 获取密钥',
    preferredLlmKeywords: ['deepseek-chat', 'deepseek-reasoner'],
    preferredEmbKeywords: [],
  },
  dashscope: {
    tagline: '阿里云百炼平台：通义千问全系列模型，企业级稳定快速，一站式支持知识库检索与配图',
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    keyUrlLabel: '前往阿里百炼获取密钥',
    preferredLlmKeywords: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen'],
    preferredEmbKeywords: ['text-embedding-v3', 'text-embedding-v2', 'embedding'],
  },
  volcengine: {
    tagline: '字节火山方舟平台：豆包大模型、知识库向量检索与视觉配图',
    keyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
    keyUrlLabel: '前往火山方舟获取密钥',
    preferredLlmKeywords: ['doubao-1-5-pro', 'doubao-pro', 'deepseek', 'doubao'],
    preferredEmbKeywords: ['doubao-embedding', 'embedding'],
  },
  openai: {
    tagline: 'OpenAI 官方接口：支持 GPT 对话写作、知识库检索与 AI 配图',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyUrlLabel: '前往 OpenAI 获取密钥',
    preferredLlmKeywords: ['gpt-4.1', 'gpt-4o', 'gpt-5', 'gpt-4'],
    preferredEmbKeywords: ['text-embedding-3-large', 'text-embedding-3-small', 'embedding'],
  },
};

const QUICK_START_PROVIDER_IDS = ['siliconflow', 'deepseek', 'dashscope'] as const;

const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请填写接口地址（需以 http:// 或 https:// 开头）';
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return '接口地址格式有误，须以 http:// 或 https:// 开头';
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) {
      return '接口地址缺少有效域名或 IP，请检查后重试';
    }
  } catch {
    return '接口地址格式无效，请检查协议、域名与端口是否正确';
  }
  return null;
}

function formatModelErrorMessage(rawError: unknown, fallback = '操作失败，请检查密钥或网络连接'): string {
  const raw = typeof rawError === 'string' ? rawError.trim() : getApiErrorMessage(rawError, fallback);
  if (!raw) return fallback;
  const lower = raw.toLowerCase();

  if (
    /\b401\b/.test(lower) ||
    lower.includes('unauthorized') ||
    lower.includes('invalid_api_key') ||
    lower.includes('incorrect api key') ||
    lower.includes('authentication') ||
    lower.includes('invalid api key')
  ) {
    return '密钥无效或已过期（401）：请检查 API Key 是否复制完整、未包含多余空格，或到平台重新生成。';
  }
  if (
    /\b402\b/.test(lower) ||
    lower.includes('insufficient_balance') ||
    lower.includes('insufficient_quota') ||
    lower.includes('arrearage') ||
    lower.includes('余额不足') ||
    lower.includes('欠费')
  ) {
    return '平台账户余额不足或额度已用完（402）：请前往对应模型平台充值后再试。';
  }
  if (
    /\b429\b/.test(lower) ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota exceeded') ||
    lower.includes('限流')
  ) {
    return '请求过于频繁或账户额度受限（429）：请稍等片刻重试，或在模型平台检查配额限制。';
  }
  if (
    /\b404\b/.test(lower) ||
    lower.includes('model_not_found') ||
    lower.includes('not found') ||
    lower.includes('does not exist')
  ) {
    return '接口地址或所选模型不可用（404）：请确认模型名称是否正确，或尝试重新拉取最新可用模型。';
  }
  if (/\b403\b/.test(lower) || lower.includes('forbidden') || lower.includes('permission denied')) {
    return '当前密钥无权访问该模型或接口（403）：请确认账号已开通该模型权限或未受地域限制。';
  }
  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnaborted') ||
    lower.includes('超时')
  ) {
    return '连接模型平台超时：请检查本机网络是否畅通；访问海外平台时请确认代理设置正常。';
  }
  if (
    lower.includes('network error') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('getaddrinfo') ||
    lower.includes('connection refused') ||
    lower.includes('connect error') ||
    lower.includes('failed to fetch')
  ) {
    return '无法连接到模型平台服务器：请检查网络连接以及接口地址是否填写正确。';
  }
  return raw;
}

function pickRecommendedModel(models: string[], preferredKeywords: string[]): string {
  if (!Array.isArray(models) || models.length === 0) return '';
  for (const kw of preferredKeywords) {
    const k = kw.toLowerCase();
    const hit = models.find((m) => m.toLowerCase().includes(k));
    if (hit) return hit;
  }
  return models[0];
}

const EMPTY_BINDINGS: {
  llm: ModelBindingItem<'llm'>;
  embedding: ModelBindingItem<'embedding'>;
  image: ModelBindingItem<'image'>;
} = {
  llm: { capability: 'llm', provider_id: '', model: '', config: {} },
  embedding: { capability: 'embedding', provider_id: '', model: '', config: {} },
  image: {
    capability: 'image',
    provider_id: '',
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

function formatTokenWanHint(tokens: number): string | null {
  if (!Number.isFinite(tokens) || tokens < 1000) return null;
  const approxCnChars = Math.round(tokens * 0.7);
  const cnLabel =
    approxCnChars >= 10000
      ? `约 ${(approxCnChars / 10000).toFixed(1)} 万中文字`
      : `约 ${approxCnChars.toLocaleString()} 中文字`;
  if (tokens >= 10000) {
    return `约 ${(tokens / 10000).toFixed(2)} 万 Tokens（${cnLabel}）`;
  }
  return cnLabel;
}

function formatAvgLatency(ms: number | undefined, perUnit: '次' | '张' = '次'): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} 秒/${perUnit}`;
  return `${Math.round(ms)} ms/${perUnit}`;
}

function formatCallDuration(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} 秒`;
  return `${Math.round(ms)} ms`;
}

function formatUsageTime(iso?: string | null, compact = false): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = compact
    ? `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`
    : `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  const timePart = `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  return `${datePart} ${timePart}`;
}

function formatImageSizeSummary(sizes?: Record<string, number>): string {
  if (!sizes) return '';
  const entries = Object.entries(sizes)
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  if (entries.length === 0) return '';
  return entries.map(([size, count]) => `${size} ×${count}张`).join(' · ');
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

const EMPTY_MODELS: ModelProviderModels = { llm: [], embedding: [], image: [] };

const RESERVED_PROVIDER_IDS = new Set(['default', 'auto', 'test', 'fetch-models']);
const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/;

interface CustomHeaderEntry {
  id: string;
  key: string;
  value: string;
}

function headersRecordToEntries(raw?: Record<string, string> | null): CustomHeaderEntry[] {
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw)
    .filter(([k, v]) => k.trim() && typeof v === 'string')
    .map(([key, value], idx) => ({
      id: `hdr-${idx}-${key}`,
      key,
      value,
    }));
}

function entriesToHeadersRecord(entries: CustomHeaderEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of entries) {
    const k = item.key.trim();
    const v = item.value.trim();
    if (k && v) {
      out[k] = v;
    }
  }
  return out;
}

function validateCustomProviderId(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (!PROVIDER_ID_REGEX.test(trimmed)) {
    return '仅支持小写字母、数字、连字符(-)与下划线(_)，且须以字母或数字开头';
  }
  if (RESERVED_PROVIDER_IDS.has(trimmed)) {
    return `「${trimmed}」为系统保留标识，请更换其他标识`;
  }
  return null;
}

function getProtocolUrlGuide(
  protocol: LlmProtocol,
  rawBase: string,
): {
  placeholder: string;
  hint: string;
  warning?: string;
  suggestedFix?: string;
} {
  const trimmed = rawBase.trim().replace(/\/+$/, '');
  if (protocol === 'anthropic') {
    let warning: string | undefined;
    let suggestedFix: string | undefined;
    if (/\/v1\/messages$/i.test(trimmed)) {
      warning = 'Anthropic 协议无需包含 /v1/messages，请保留域名根路径';
      suggestedFix = trimmed.replace(/\/v1\/messages$/i, '');
    } else if (/\/messages$/i.test(trimmed)) {
      warning = 'Anthropic 协议无需包含 /messages，请保留域名根路径';
      suggestedFix = trimmed.replace(/\/messages$/i, '');
    } else if (/\/v1$/i.test(trimmed)) {
      warning = 'Anthropic 协议建议不带 /v1 后缀（系统会自动拼接 /v1/messages）';
      suggestedFix = trimmed.replace(/\/v1$/i, '');
    }
    return {
      placeholder: 'https://api.anthropic.com',
      hint: 'Anthropic 格式：填写根路径（不带 /v1），系统自动拼接 /v1/messages',
      warning,
      suggestedFix,
    };
  }

  if (protocol === 'openai_responses') {
    let warning: string | undefined;
    let suggestedFix: string | undefined;
    if (/\/responses$/i.test(trimmed)) {
      warning = '无需附加 /responses 路径后缀，填写至 /v1 即可';
      suggestedFix = trimmed.replace(/\/responses$/i, '');
    }
    return {
      placeholder: 'https://api.openai.com/v1',
      hint: 'OpenAI Responses 格式：建议填写至 /v1，无需包含 /responses',
      warning,
      suggestedFix,
    };
  }

  let warning: string | undefined;
  let suggestedFix: string | undefined;
  if (/\/chat\/completions$/i.test(trimmed)) {
    warning = '无需附加 /chat/completions 后缀，填写至 /v1 即可';
    suggestedFix = trimmed.replace(/\/chat\/completions$/i, '');
  } else if (/\/completions$/i.test(trimmed)) {
    warning = '无需附加 /completions 后缀，填写至 /v1 即可';
    suggestedFix = trimmed.replace(/\/completions$/i, '');
  }
  return {
    placeholder: 'https://api.example.com/v1',
    hint: 'OpenAI 兼容格式：建议填写至 /v1，无需包含 /chat/completions',
    warning,
    suggestedFix,
  };
}

function normalizeProviderItem(raw: ModelProviderItem): ModelProviderItem {
  const caps = Array.isArray(raw.capabilities)
    ? raw.capabilities.filter((c): c is ModelCapability => c === 'llm' || c === 'embedding' || c === 'image')
    : [];
  const rawModels = raw.models || { llm: [], embedding: [], image: [] };
  const extraHeaders =
    raw.custom_headers && typeof raw.custom_headers === 'object'
      ? raw.custom_headers
      : raw.extra && typeof raw.extra.custom_headers === 'object' && raw.extra.custom_headers !== null
      ? (raw.extra.custom_headers as Record<string, string>)
      : {};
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
    custom_headers: extraHeaders,
  };
}

interface ProviderEditorDraft {
  id: string;
  name: string;
  api_base: string;
  api_key: string;
  clear_api_key: boolean;
  llm_protocol: LlmProtocol;
  image_protocol: string;
  capabilities: ModelCapability[];
  enabled: boolean;
  custom_headers: CustomHeaderEntry[];
}

function createDraftFromProvider(p: ModelProviderItem): ProviderEditorDraft {
  return {
    id: p.id,
    name: p.name,
    api_base: p.api_base || '',
    api_key: '',
    clear_api_key: false,
    llm_protocol: normalizeLlmProtocol(p.llm_protocol),
    image_protocol: p.image_protocol || '',
    capabilities: [...p.capabilities],
    enabled: p.enabled,
    custom_headers: headersRecordToEntries(p.custom_headers),
  };
}

type AgentModel = AgentModelConfig;

interface RbacRole {
  id: string;
  name: string;
  display_name: string;
  description: string;
  is_system?: boolean;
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
  role?: string;
  avatar?: string | null;
  is_active?: boolean;
  has_password?: boolean;
  auth_providers?: string[];
  feishu_tenant_key?: string;
  roles?: Array<{ id: string; name: string; display_name: string }>;
}

export default function SettingsPage() {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    user: currentUser,
    authRequired,
    dbType,
    setAuthRequired,
    setDbType,
    setUser,
    setToken,
    resetProjects,
    logout,
  } = useAppStore();

  // 服务连接页签状态（仅 Electron 桌面端可见）
  const isElectron = isElectronApp();
  const tabAccess = getSettingsTabAccess(currentUser, authRequired, isElectron);
  const { canManageLlm, canManageAgents, canManageRbac, canViewUsage } = tabAccess;
  const canAccessKnowledge = hasAnyPermission(
    currentUser,
    ['knowledge.search', 'knowledge.create', 'knowledge.upload', 'knowledge.delete'],
    authRequired,
  );
  const defaultTab = getDefaultSettingsTab(tabAccess);
  const [activeTab, setActiveTab] = useState<SettingsTab>(
    () => resolveSettingsTabParam(searchParams.get('tab'), tabAccess) || defaultTab,
  );
  const [agentsInitialView, setAgentsInitialView] = useState<AgentSkillPanelView>(() =>
    searchParams.get('tab') === 'skills' || searchParams.get('view') === 'skills' ? 'skills' : 'agents'
  );
  const {
    batchChapterConcurrency,
    pipelineConcurrency,
    defaultGenMode,
    defaultApplyRevisionHistory,
    defaultEnableIllustration,
    defaultIllustrationSize,
    defaultRemoveWatermark,
    defaultNewsLookbackHours,
    defaultNewsMaxPages,
    defaultAiPickThreshold,
    updatePreferences,
    resetPreferences,
  } = usePreferencesStore();
  const [prefsNotice, setPrefsNotice] = useState<string>('');
  const prefsNoticeTimerRef = useRef<number | null>(null);

  const flashPrefsNotice = useCallback((text: string) => {
    setPrefsNotice(text);
    if (prefsNoticeTimerRef.current !== null) {
      window.clearTimeout(prefsNoticeTimerRef.current);
    }
    prefsNoticeTimerRef.current = window.setTimeout(() => {
      setPrefsNotice('');
      prefsNoticeTimerRef.current = null;
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (prefsNoticeTimerRef.current !== null) {
        window.clearTimeout(prefsNoticeTimerRef.current);
      }
    };
  }, []);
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
  const [connDraftLocalPort, setConnDraftLocalPort] = useState<string>('');
  const [connActivePort, setConnActivePort] = useState<number>(() =>
    inferLocalPortFromBase(getApiBase())
  );
  const [connActiveAllowLan, setConnActiveAllowLan] = useState(false);
  const [connDraftAllowLan, setConnDraftAllowLan] = useState(false);
  const [connLanAddresses, setConnLanAddresses] = useState<string[]>([]);
  const [copiedBrowserUrl, setCopiedBrowserUrl] = useState<string | null>(null);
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
  const [tokenUsage, setTokenUsage] = useState<ModelUsageReportResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageResetting, setUsageResetting] = useState(false);
  const [confirmResetUsage, setConfirmResetUsage] = useState(false);
  const [usageCapabilityFilter, setUsageCapabilityFilter] = useState<'all' | ModelCapability>('all');
  const hubInitializedRef = useRef(false);
  const hubLoadSeqRef = useRef(0);
  const selectedProviderIdRef = useRef('');
  const providerPoolSectionRef = useRef<HTMLElement | null>(null);

  // 新手快速启用 AI 向导状态（尚未配置对话大模型时置顶展示）
  const [quickStartProviderId, setQuickStartProviderId] = useState<string>('siliconflow');
  const [quickStartApiKey, setQuickStartApiKey] = useState<string>('');
  const [showQuickStartKey, setShowQuickStartKey] = useState<boolean>(false);
  const [quickStartBusy, setQuickStartBusy] = useState<boolean>(false);
  const [quickStartFeedback, setQuickStartFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 子面板未保存状态追踪（切换顶栏页签时提示确认，防止静默丢草稿）
  const [agentsDirty, setAgentsDirty] = useState(false);
  const [templatesDirty, setTemplatesDirty] = useState(false);

  // 第一层：默认能力模型分配草稿
  const [llmBindDraft, setLlmBindDraft] = useState({ provider_id: '', model: '' });
  const [embBindDraft, setEmbBindDraft] = useState({ provider_id: '', model: '' });
  const [imgBindDraft, setImgBindDraft] = useState({
    provider_id: '',
    model: '',
    default_size: 'landscape_16_9',
    remove_watermark: true,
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
    id: '',
    name: '',
    api_base: '',
    api_key: '',
    clear_api_key: false,
    llm_protocol: 'openai',
    image_protocol: '',
    capabilities: ['llm'],
    enabled: true,
    custom_headers: [],
  });
  const [draftModels, setDraftModels] = useState<ModelProviderModels>(EMPTY_MODELS);
  const [showProviderApiKey, setShowProviderApiKey] = useState(false);
  const [customHeadersExpanded, setCustomHeadersExpanded] = useState(false);
  const [providerSaving, setProviderSaving] = useState(false);
  const [providerTesting, setProviderTesting] = useState(false);
  const [providerTestFeedback, setProviderTestFeedback] = useState<{
    success: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);
  const [providerTogglingEnabled, setProviderTogglingEnabled] = useState(false);
  const [providerDeleting, setProviderDeleting] = useState(false);
  const [confirmDeleteProviderId, setConfirmDeleteProviderId] = useState('');
  const [providerFeedback, setProviderFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [fetchingProviderModels, setFetchingProviderModels] = useState(false);
  const [providerFetchFeedback, setProviderFetchFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [providerModelTab, setProviderModelTab] = useState<ModelCapability>('llm');
  const [providerModelFilter, setProviderModelFilter] = useState('');
  const [newCustomModelInput, setNewCustomModelInput] = useState('');
  const [showProviderModelsPanel, setShowProviderModelsPanel] = useState(false);
  const [mutatingModelList, setMutatingModelList] = useState(false);
  const [quickBindingKey, setQuickBindingKey] = useState('');

  const [agents, setAgents] = useState<AgentModel[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [templateCount, setTemplateCount] = useState<number>(0);

  const [rbacRoles, setRbacRoles] = useState<RbacRole[]>([]);
  const [rbacPermissions, setRbacPermissions] = useState<RbacPermission[]>([]);
  const [rbacUsers, setRbacUsers] = useState<RbacUser[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [rbacLoading, setRbacLoading] = useState(false);
  const [rbacMessage, setRbacMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const categoriesInitializedRef = useRef(false);
  const [permMutationBusy, setPermMutationBusy] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [userSaving, setUserSaving] = useState(false);
  const [userDialogError, setUserDialogError] = useState('');
  const [showCreateUserDialog, setShowCreateUserDialog] = useState(false);
  const [newUserName, setNewUserName] = useState('');
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [showNewUserPassword, setShowNewUserPassword] = useState(false);
  const [newUserRoleIds, setNewUserRoleIds] = useState<string[]>([]);
  const [editingUserId, setEditingUserId] = useState<string>('');
  const [editUserName, setEditUserName] = useState('');
  const [editUserEmail, setEditUserEmail] = useState('');
  const [editUserPassword, setEditUserPassword] = useState('');
  const [showEditUserPassword, setShowEditUserPassword] = useState(false);
  const [editUserRoleIds, setEditUserRoleIds] = useState<string[]>([]);
  const [confirmUnbindFeishuId, setConfirmUnbindFeishuId] = useState<string>('');
  const [userActionBusyId, setUserActionBusyId] = useState<string>('');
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
      const latestStore = useAppStore.getState();
      const storedToken = localStorage.getItem('bidmaster_token');
      const hasValidToken = Boolean(
        latestStore.token || (storedToken && storedToken !== 'null' && storedToken !== 'undefined'),
      );
      if (!required || hasValidToken) {
        void latestStore.refreshProjects().catch(() => undefined);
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
    (targetBase: string, options?: { onReady?: (status: BackendStatus) => void }) => {
      clearConnPollTimer();
      if (!window.electronAPI?.getBackendStatus) return;

      let attempts = 0;
      let latestBase = targetBase;
      connPollTimerRef.current = window.setInterval(async () => {
        attempts += 1;
        try {
          const status = await window.electronAPI!.getBackendStatus();
          setConnBackendStatus(status);
          if (status.mode === 'local' && status.apiBase) {
            latestBase = setServerApiBase(status.apiBase);
            setConnActiveApiBase(latestBase);
          }
          if (status.mode === 'local' && status.port) {
            setConnActivePort(status.port);
          }
          if (Array.isArray(status.lanAddresses)) {
            setConnLanAddresses(status.lanAddresses);
          }
          if (status.state === 'running' || status.state === 'external') {
            clearConnPollTimer();
            if (status.health && typeof status.health.auth_required === 'boolean') {
              setConnHealth(status.health);
              setConnHealthError(null);
              syncStoreFromConnHealth(status.health, latestBase);
            } else {
              await refreshConnectionHealth(latestBase);
            }
            options?.onReady?.(status);
            return;
          }
          if (status.state !== 'starting' || attempts >= 20) {
            clearConnPollTimer();
            if (status.state === 'error' && status.error) {
              setConnHealth(null);
              setConnHealthError(status.error);
              setConnFeedback({ type: 'error', text: status.error });
            } else if (attempts >= 20) {
              setConnHealth(null);
              setConnHealthError('本地服务启动耗时较长，暂未就绪，请尝试点击「重启本地内置服务」');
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
    if (!window.electronAPI?.getConfig) {
      return;
    }
    try {
      const cfg = await window.electronAPI.getConfig();
      setConnActiveMode(cfg.mode);
      setConnDraftMode(cfg.mode);
      setConnDraftRemoteUrl(cfg.remoteApiUrl || '');
      setConnDraftLocalPort(cfg.localPort && cfg.localPort > 0 ? String(cfg.localPort) : '');
      setConnActivePort(cfg.activePort || cfg.localPort || inferLocalPortFromBase(cfg.effectiveApiBase));
      setConnActiveAllowLan(Boolean(cfg.allowLanAccess));
      setConnDraftAllowLan(Boolean(cfg.allowLanAccess));
      setConnLanAddresses(Array.isArray(cfg.lanAddresses) ? cfg.lanAddresses : []);
      let applied = setServerApiBase(cfg.effectiveApiBase);
      setConnActiveApiBase(applied);

      const status = await window.electronAPI.getBackendStatus();
      setConnBackendStatus(status);
      if (cfg.mode === 'local' && status.apiBase) {
        applied = setServerApiBase(status.apiBase);
        setConnActiveApiBase(applied);
      }
      if (cfg.mode === 'local' && status.port) {
        setConnActivePort(status.port);
      }
      if (Array.isArray(status.lanAddresses)) {
        setConnLanAddresses(status.lanAddresses);
      }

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
      // 回退到直接探测
    }

    await refreshConnectionHealth(getApiBase());
  }, [refreshConnectionHealth, startConnBackendPolling, syncStoreFromConnHealth]);

  const loadModelHub = useCallback(
    async (options?: {
      forceSyncBindings?: boolean;
      syncBindingCap?: ModelCapability;
      selectProviderId?: string;
      syncEditorDraft?: boolean;
    }) => {
      const seq = ++hubLoadSeqRef.current;
      setHubLoading(true);
      setHubError(null);
      try {
        const res = await llmApi.getModelHub();
        if (seq !== hubLoadSeqRef.current) return;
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

        const syncAll = options?.forceSyncBindings === true || !hubInitializedRef.current;
        if (syncAll) {
          hubInitializedRef.current = true;
        }
        if (syncAll || options?.syncBindingCap === 'llm') {
          setLlmBindDraft({
            provider_id: nextBindings.llm.provider_id || '',
            model: nextBindings.llm.model || '',
          });
        }
        if (syncAll || options?.syncBindingCap === 'embedding') {
          setEmbBindDraft({
            provider_id: nextBindings.embedding.provider_id || '',
            model: nextBindings.embedding.model || '',
          });
        }
        if (syncAll || options?.syncBindingCap === 'image') {
          setImgBindDraft({
            provider_id: nextBindings.image.provider_id || '',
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
          setCustomHeadersExpanded(Object.keys(nextSelectedProvider.custom_headers || {}).length > 0);
          setProviderModelTab((curTab) =>
            nextSelectedProvider!.capabilities.includes(curTab)
              ? curTab
              : (nextSelectedProvider!.capabilities[0] || 'llm'),
          );
        }
      } catch (e: unknown) {
        if (seq !== hubLoadSeqRef.current) return;
        setHubError(getApiErrorMessage(e, '加载模型配置中心失败'));
      } finally {
        if (seq === hubLoadSeqRef.current) {
          setHubLoading(false);
        }
      }
    },
    [],
  );

  const refreshTokenUsage = useCallback(async () => {
    if (!canViewUsage) return;
    setUsageLoading(true);
    setUsageError(null);
    try {
      const res = await llmApi.getUsage();
      setTokenUsage(res.data);
    } catch (e: unknown) {
      setUsageError(getApiErrorMessage(e, '加载模型用量统计失败，请稍后重试'));
    } finally {
      setUsageLoading(false);
    }
  }, [canViewUsage]);

  const handleResetTokenUsage = async () => {
    if (!canManageLlm) return;
    setUsageResetting(true);
    setUsageError(null);
    try {
      const res = await llmApi.resetUsage();
      setTokenUsage(res.data);
      setConfirmResetUsage(false);
    } catch (e: unknown) {
      setUsageError(getApiErrorMessage(e, '清空模型用量统计失败，请稍后重试'));
    } finally {
      setUsageResetting(false);
    }
  };

  const loadData = useCallback(async (forceSync = false) => {
    try {
      const [, skillsRes, usageRes, agentsRes, templatesRes] = await Promise.allSettled([
        canManageLlm
          ? loadModelHub({ forceSyncBindings: forceSync, syncEditorDraft: forceSync })
          : Promise.resolve(),
        canManageAgents ? skillApi.list() : Promise.resolve(null),
        canViewUsage ? llmApi.getUsage() : Promise.resolve(null),
        canManageAgents ? llmApi.listAgentModels() : Promise.resolve(null),
        formatApi.listTemplates(),
      ]);

      if (skillsRes.status === 'fulfilled' && skillsRes.value) {
        setSkills(skillsRes.value.data.skills || []);
      }
      if (usageRes.status === 'fulfilled' && usageRes.value) {
        setTokenUsage(usageRes.value.data);
        setUsageError(null);
      } else if (usageRes.status === 'rejected' && canViewUsage) {
        setUsageError(getApiErrorMessage(usageRes.reason, '加载模型用量统计失败'));
      }
      if (agentsRes.status === 'fulfilled' && agentsRes.value) {
        const loadedAgents: AgentModel[] = (agentsRes.value.data.agents || []).map((a) => ({
          ...a,
          provider_id: a.provider_id || '',
        }));
        setAgents(loadedAgents);
      }
      if (templatesRes.status === 'fulfilled') {
        const loadedTemplates = templatesRes.value.data?.templates;
        if (Array.isArray(loadedTemplates)) {
          setTemplateCount(loadedTemplates.length);
        }
      }
    } catch (e) {
      console.error('加载配置失败', e);
    }
  }, [canManageLlm, canManageAgents, canViewUsage, loadModelHub]);

  const refreshAgentsAndSkills = useCallback(async () => {
    if (!canManageAgents) return;
    const [agentsRes, skillsRes] = await Promise.allSettled([
      llmApi.listAgentModels(),
      skillApi.list(),
    ]);
    if (agentsRes.status === 'fulfilled') {
      setAgents(
        (agentsRes.value.data.agents || []).map((a) => ({
          ...a,
          provider_id: a.provider_id || '',
        })),
      );
    }
    if (skillsRes.status === 'fulfilled') {
      setSkills(skillsRes.value.data?.skills || []);
    }
  }, [canManageAgents]);

  const loadRbacData = useCallback(async () => {
    setRbacLoading(true);
    try {
      const [rolesRes, permsRes, usersRes] = await Promise.allSettled([
        rbacApi.listRoles(),
        rbacApi.listPermissions(),
        rbacApi.listUsers(),
      ]);
      const errors: string[] = [];
      if (rolesRes.status === 'fulfilled') {
        const rawRoles: RbacRole[] = rolesRes.value.data.roles || rolesRes.value.data || [];
        const rolePriority = (name: string) => {
          const normalized = String(name || '').toLowerCase();
          if (normalized === SYSTEM_ROLES.MEMBER) return 0;
          if (normalized === SYSTEM_ROLES.ADMIN) return 1;
          return 2;
        };
        const nextRoles = [...rawRoles].sort((a, b) => rolePriority(a.name) - rolePriority(b.name));
        setRbacRoles(nextRoles);
        setSelectedRoleId((prev) => {
          if (prev && nextRoles.some((r) => r.id === prev)) return prev;
          const memberRole = nextRoles.find((r) => r.name === SYSTEM_ROLES.MEMBER);
          return memberRole?.id || nextRoles[0]?.id || '';
        });
      } else {
        errors.push(getApiErrorMessage(rolesRes.reason, '加载角色列表失败'));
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
        if (!categoriesInitializedRef.current) {
          categoriesInitializedRef.current = true;
          const categories = new Set<string>(perms.map((p) => p.category));
          setExpandedCategories(categories);
        }
      } else {
        errors.push(getApiErrorMessage(permsRes.reason, '加载权限列表失败'));
      }
      if (usersRes.status === 'fulfilled') {
        setRbacUsers(usersRes.value.data.users || usersRes.value.data || []);
      } else {
        errors.push(getApiErrorMessage(usersRes.reason, '加载用户列表失败'));
      }
      if (errors.length > 0) {
        setRbacMessage({ type: 'error', text: errors[0] });
      }
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, '加载用户与权限数据失败') });
    } finally {
      setRbacLoading(false);
    }
  }, []);

  useEffect(() => {
    const rawTab = searchParams.get('tab');
    const requested = resolveSettingsTabParam(rawTab, {
      authRequired,
      isElectron,
      canManageLlm,
      canViewUsage,
      canManageAgents,
      canManageRbac,
    });
    if (requested) {
      setActiveTab(requested);
    }
    if (rawTab === 'skills' && canManageAgents) {
      setAgentsInitialView('skills');
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('tab', 'agents');
      nextParams.set('view', 'skills');
      setSearchParams(nextParams, { replace: true });
    } else if (rawTab === 'agents' && canManageAgents) {
      const rawView = searchParams.get('view');
      if (rawView === 'skills' || rawView === 'agents') {
        setAgentsInitialView(rawView);
      }
    }
  }, [
    searchParams,
    authRequired,
    isElectron,
    canManageLlm,
    canViewUsage,
    canManageAgents,
    canManageRbac,
    setSearchParams,
  ]);

  useEffect(() => {
    const isAllowedTab = (tab: SettingsTab): boolean => {
      if (tab === 'llm') return canManageLlm;
      if (tab === 'usage') return canViewUsage;
      if (tab === 'agents') return canManageAgents;
      if (tab === 'users' || tab === 'rbac') return canManageRbac;
      if (tab === 'connection') return isElectron;
      return true;
    };
    if (!isAllowedTab(activeTab)) {
      setActiveTab(defaultTab);
    }
  }, [canManageLlm, canViewUsage, canManageAgents, canManageRbac, isElectron, activeTab, defaultTab]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (activeTab === 'usage' && canViewUsage) {
      void refreshTokenUsage();
    }
  }, [activeTab, canViewUsage, refreshTokenUsage]);

  useEffect(() => {
    if (activeTab === 'agents' && canManageAgents) {
      void refreshAgentsAndSkills();
    }
  }, [activeTab, canManageAgents, refreshAgentsAndSkills]);

  useEffect(() => {
    if ((activeTab === 'users' || activeTab === 'rbac') && canManageRbac) {
      void loadRbacData();
    }
  }, [activeTab, canManageRbac, loadRbacData]);

  useEffect(() => {
    if (isElectron && activeTab === 'connection') {
      void loadConnectionState();
    }
    return () => {
      clearConnPollTimer();
    };
  }, [isElectron, activeTab, loadConnectionState, clearConnPollTimer]);

  const isProviderEditorDirty = (): boolean => {
    if (isCreatingProvider) {
      return Boolean(
        providerDraft.name.trim() ||
          providerDraft.api_base.trim() ||
          providerDraft.api_key.trim() ||
          providerDraft.custom_headers.some((h) => h.key.trim() || h.value.trim()),
      );
    }
    const saved = hubProviders.find((p) => p.id === selectedProviderId);
    if (!saved) return false;
    if (providerDraft.api_key.trim() || providerDraft.clear_api_key) return true;
    if (providerDraft.api_base.trim() !== (saved.api_base || '').trim()) return true;
    if (!saved.is_builtin && providerDraft.name.trim() !== saved.name.trim()) return true;
    if (providerDraft.llm_protocol !== normalizeLlmProtocol(saved.llm_protocol)) return true;
    if ((providerDraft.image_protocol || '') !== (saved.image_protocol || '')) return true;
    if (providerDraft.capabilities.join(',') !== saved.capabilities.join(',')) return true;
    const savedHeaders = JSON.stringify(saved.custom_headers || {});
    const draftHeaders = JSON.stringify(entriesToHeadersRecord(providerDraft.custom_headers));
    return savedHeaders !== draftHeaders;
  };

  const handleSelectTab = (tab: SettingsTab) => {
    if (tab === activeTab) return;
    if (
      (activeTab === 'agents' && agentsDirty) ||
      (activeTab === 'templates' && templatesDirty) ||
      (activeTab === 'llm' && isProviderEditorDirty())
    ) {
      const ok = window.confirm('当前页面有尚未保存的修改，切换页签将丢失未保存内容，确定继续吗？');
      if (!ok) return;
    }
    if (activeTab === 'agents') setAgentsDirty(false);
    if (activeTab === 'templates') setTemplatesDirty(false);
    setActiveTab(tab);
    if (tab === 'agents') {
      setAgentsInitialView('agents');
    }
    setSearchParams({ tab }, { replace: true });
  };

  const handleAgentSkillViewChange = (view: AgentSkillPanelView) => {
    setAgentsInitialView(view);
    if (activeTab === 'agents') {
      setSearchParams(view === 'skills' ? { tab: 'agents', view: 'skills' } : { tab: 'agents' }, {
        replace: true,
      });
    }
  };

  const computeConnDraftTarget = (): { ok: true; base: string; port: number; unsavedLocalPort?: boolean } | { ok: false; error: string } => {
    const trimmedPort = connDraftLocalPort.trim();
    const isAutoPort = trimmedPort === '' || trimmedPort === '0';
    const port = isAutoPort ? 0 : Number(trimmedPort);
    if (connDraftMode === 'local') {
      if (!isAutoPort && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        return { ok: false, error: '请输入有效的本地端口号（1 - 65535），或留空自动分配空闲端口' };
      }
      const runningPort =
        connBackendStatus?.mode === 'local' && connBackendStatus.port
          ? connBackendStatus.port
          : connActivePort || inferLocalPortFromBase(connActiveApiBase);
      const unsavedLocalPort = connActiveMode === 'local' && port > 0 && port !== runningPort;
      const probePort = unsavedLocalPort ? runningPort : port > 0 ? port : runningPort;
      return { ok: true, base: `http://127.0.0.1:${probePort}/api`, port, unsavedLocalPort };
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
    const safePort = !isAutoPort && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
    return { ok: true, base: normalized, port: safePort };
  };

  const handleTestServerConnection = async () => {
    setConnFeedback(null);
    const target = computeConnDraftTarget();
    if (!target.ok) {
      setConnTestResult({ ok: false, message: target.error });
      return;
    }
    if (target.unsavedLocalPort) {
      setConnTestResult({
        ok: false,
        degraded: true,
        message: `新端口 ${target.port} 尚未保存生效，请先点击「保存并生效」重启本地服务后再测试`,
      });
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
    if (!window.electronAPI?.saveConfig) return;
    setConnFeedback(null);
    const target = computeConnDraftTarget();
    if (!target.ok) {
      setConnFeedback({ type: 'error', text: target.error });
      return;
    }

    const prevBase = connActiveApiBase;
    const prevAllowLan = connActiveAllowLan;
    setConnSaving(true);
    clearConnPollTimer();
    try {
      const saved = await window.electronAPI.saveConfig({
        mode: connDraftMode,
        remoteApiUrl: connDraftRemoteUrl.trim(),
        localPort: target.port,
        allowLanAccess: connDraftAllowLan,
      });
      const status = saved.backendStatus || (await window.electronAPI.getBackendStatus());
      const effectiveBase =
        saved.mode === 'local' && status.apiBase ? status.apiBase : saved.effectiveApiBase;
      const normalizedNextBase = normalizeApiBase(effectiveBase) || '/api';
      const normalizedPrevBase = normalizeApiBase(prevBase) || '/api';
      const baseChanged = normalizedNextBase !== normalizedPrevBase;
      if (baseChanged) {
        localStorage.removeItem('bidmaster_token');
        localStorage.removeItem('bidmaster_user');
        setToken(null);
        resetProjects();
      }
      const applied = setServerApiBase(effectiveBase);
      const savedMode: ConnectionMode = saved.mode;
      const savedAllowLan = Boolean(saved.allowLanAccess);
      const activePort =
        saved.mode === 'local'
          ? status.port || saved.activePort || saved.localPort || inferLocalPortFromBase(applied)
          : saved.localPort;
      setConnActiveMode(saved.mode);
      setConnActiveApiBase(applied);
      setConnDraftRemoteUrl(saved.remoteApiUrl || '');
      setConnDraftLocalPort(saved.localPort && saved.localPort > 0 ? String(saved.localPort) : '');
      setConnActivePort(activePort);
      setConnActiveAllowLan(savedAllowLan);
      setConnDraftAllowLan(savedAllowLan);
      if (Array.isArray(saved.lanAddresses)) {
        setConnLanAddresses(saved.lanAddresses);
      }

      setConnBackendStatus(status);
      if (Array.isArray(status.lanAddresses)) {
        setConnLanAddresses(status.lanAddresses);
      }

      if (saved.mode === 'local' && status.state === 'starting') {
        if (baseChanged) {
          logout();
        }
        setAuthRequired(false);
        setDbType('sqlite');
        setUser(DEFAULT_LOCAL_USER);
        setConnHealth(null);
        setConnHealthError(null);
        startConnBackendPolling(applied, {
          onReady: (readyStatus) => {
            const finalPort = readyStatus.port || activePort;
            setConnFeedback({
              type: 'success',
              text: savedAllowLan
                ? `本地服务已就绪（端口 ${finalPort}），同一局域网同事现在可以通过下方网址在浏览器访问`
                : `本地单机服务已就绪（端口 ${finalPort}，仅本电脑使用）`,
            });
          },
        });
        const startMessage = status.portFallbackReason
          ? `${status.portFallbackReason}，正在启动内置服务...`
          : savedAllowLan !== prevAllowLan
            ? savedAllowLan
              ? `已开启局域网访问，正在重启本地服务（端口 ${activePort}）...`
              : `已关闭局域网访问，正在重启本地服务（仅本电脑使用）...`
            : '已切换到本地单机模式，正在启动内置服务并免登录留在工作台...';
        setConnFeedback({ type: 'success', text: startMessage });
        return;
      }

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
          const localSavedMessage =
            savedMode === 'local'
              ? status.state === 'external' && savedAllowLan !== prevAllowLan
                ? '配置已保存；当前正在复用外部已启动的服务，访问范围由外部服务决定'
                : savedAllowLan
                  ? `本地单机配置已生效，已允许同一局域网同事在浏览器访问（端口 ${activePort}）`
                  : `本地单机配置已生效（仅本电脑使用，端口 ${activePort}）`
              : '已连接到免登录远程服务，配置已生效';
          setConnFeedback({
            type: 'success',
            text: localSavedMessage,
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
          navigate('/login', { replace: true });
          return;
        }
        setConnFeedback({ type: 'error', text: '已保存远程地址，但目标服务暂时不可达，请检查网络或服务状态' });
      } else {
        if (baseChanged) {
          localStorage.removeItem('bidmaster_token');
          localStorage.removeItem('bidmaster_user');
          setToken(null);
          resetProjects();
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
    setConnHealthError(null);
    clearConnPollTimer();
    try {
      const status = await window.electronAPI.restartBackend();
      setConnBackendStatus(status);
      const nextBase = status.mode === 'local' && status.apiBase ? setServerApiBase(status.apiBase) : connActiveApiBase;
      setConnActiveApiBase(nextBase);
      if (status.mode === 'local' && status.port) {
        setConnActivePort(status.port);
      }
      if (Array.isArray(status.lanAddresses)) {
        setConnLanAddresses(status.lanAddresses);
      }

      if (status.state === 'error') {
        const errMsg = status.error || '本地服务重启失败，请检查端口占用或安装环境';
        setConnHealth(null);
        setConnHealthError(errMsg);
        setConnFeedback({ type: 'error', text: errMsg });
        return;
      }

      if (status.state === 'starting') {
        setConnFeedback({ type: 'success', text: '正在重启本地内置服务，请稍候...' });
        startConnBackendPolling(nextBase, {
          onReady: (readyStatus) => {
            setConnFeedback({
              type: 'success',
              text: readyStatus.port
                ? `本地内置服务已重启并就绪（当前端口：${readyStatus.port}）`
                : '本地内置服务已重启并恢复正常',
            });
          },
        });
      } else if (status.state === 'running' || status.state === 'external') {
        if (status.health && typeof status.health.auth_required === 'boolean') {
          setConnHealth(status.health);
          setConnHealthError(null);
          syncStoreFromConnHealth(status.health, nextBase);
        } else {
          await refreshConnectionHealth(nextBase);
        }
        setConnFeedback({
          type: 'success',
          text: status.port
            ? `本地内置服务已重启成功（当前运行端口：${status.port}）`
            : '本地内置服务已重启成功',
        });
      } else {
        await refreshConnectionHealth(nextBase);
      }
    } catch (err: unknown) {
      const errMsg = getApiErrorMessage(err, '重启本地服务失败');
      setConnHealthError(errMsg);
      setConnFeedback({ type: 'error', text: errMsg });
    } finally {
      setConnRestarting(false);
    }
  };

  // ========== Model Hub 新手一键启用 AI ==========
  const handleQuickStartSetup = async () => {
    const targetProvider = hubProviders.find((p) => p.id === quickStartProviderId);
    if (!targetProvider) {
      setQuickStartFeedback({ type: 'error', text: '未找到选中的模型平台，请先刷新页面' });
      return;
    }
    const rawKey = quickStartApiKey.trim();
    if (!rawKey && !targetProvider.has_api_key) {
      setQuickStartFeedback({ type: 'error', text: `请先粘贴「${targetProvider.name}」的 API Key` });
      return;
    }

    setQuickStartBusy(true);
    setQuickStartFeedback(null);
    try {
      // 1) 若用户输入了新密钥，先拉取/验证再落库，避免把无效密钥写进配置
      const fetchRes = await llmApi.fetchProviderModels(targetProvider.id, {
        api_base: targetProvider.api_base || undefined,
        api_key: rawKey || undefined,
        llm_protocol: normalizeLlmProtocol(targetProvider.llm_protocol),
        kind: 'all',
      });
      if (!fetchRes.data?.success) {
        setQuickStartFeedback({
          type: 'error',
          text: formatModelErrorMessage(fetchRes.data?.error || '密钥验证失败'),
        });
        return;
      }

      // 2) 保存密钥并确保平台处于启用状态
      const updatePayload: UpdateModelProviderRequest = {
        enabled: true,
        ...(rawKey ? { api_key: rawKey } : {}),
      };
      const saveRes = await llmApi.updateModelProvider(targetProvider.id, updatePayload);
      if (saveRes.data?.success === false) {
        setQuickStartFeedback({
          type: 'error',
          text: formatModelErrorMessage(saveRes.data.error || '保存密钥失败'),
        });
        return;
      }

      const fetchedModels = fetchRes.data.models || EMPTY_MODELS;
      const guide = BUILTIN_PROVIDER_GUIDES[targetProvider.id];
      const llmCandidates =
        Array.isArray(fetchedModels.llm) && fetchedModels.llm.length > 0
          ? fetchedModels.llm
          : targetProvider.models.llm || [];
      const chosenLlm = pickRecommendedModel(llmCandidates, guide?.preferredLlmKeywords || []);

      if (chosenLlm) {
        await llmApi.updateModelBinding('llm', {
          provider_id: targetProvider.id,
          model: chosenLlm,
        });
      }

      // 若同一平台也支持知识库检索且当前尚未配置向量模型，顺手自动绑定推荐检索模型
      let autoBoundEmb = '';
      if (
        !hubBindings.embedding.provider_id &&
        targetProvider.capabilities.includes('embedding') &&
        Array.isArray(fetchedModels.embedding) &&
        fetchedModels.embedding.length > 0
      ) {
        const chosenEmb = pickRecommendedModel(
          fetchedModels.embedding,
          guide?.preferredEmbKeywords || [],
        );
        if (chosenEmb) {
          try {
            await llmApi.updateModelBinding('embedding', {
              provider_id: targetProvider.id,
              model: chosenEmb,
            });
            autoBoundEmb = chosenEmb;
          } catch {
            // 知识库检索为可选项，绑定失败不影响对话模型就绪
          }
        }
      }

      setQuickStartApiKey('');
      await loadModelHub({
        forceSyncBindings: true,
        selectProviderId: targetProvider.id,
        syncEditorDraft: true,
      });
      setQuickStartFeedback({
        type: 'success',
        text: chosenLlm
          ? `已启用「${targetProvider.name}」并自动设为默认对话模型（${chosenLlm}）${autoBoundEmb ? `，同时已就绪知识库检索模型（${autoBoundEmb}）` : ''}，现在就可以开始写标书了！`
          : `已保存「${targetProvider.name}」密钥，请在下方选择要使用的对话模型。`,
      });
    } catch (e: unknown) {
      setQuickStartFeedback({
        type: 'error',
        text: formatModelErrorMessage(e, '一键配置失败，请检查密钥与网络连接'),
      });
    } finally {
      setQuickStartBusy(false);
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
    if (isProviderEditorDirty()) {
      const ok = window.confirm('当前平台配置有尚未保存的修改，切换平台将丢失这些修改，确定继续吗？');
      if (!ok) return;
    }
    setIsCreatingProvider(false);
    selectedProviderIdRef.current = target.id;
    setSelectedProviderId(target.id);
    setProviderDraft(createDraftFromProvider(target));
    setShowProviderApiKey(false);
    setCustomHeadersExpanded(Object.keys(target.custom_headers || {}).length > 0);
    setConfirmDeleteProviderId('');
    setProviderFeedback(null);
    setProviderTestFeedback(null);
    setProviderFetchFeedback(null);
    setProviderModelFilter('');
    setNewCustomModelInput('');
    setProviderModelTab((cur) => (target.capabilities.includes(cur) ? cur : (target.capabilities[0] || 'llm')));
  };

  const handleStartCreateProvider = () => {
    if (!isCreatingProvider && isProviderEditorDirty()) {
      const ok = window.confirm('当前平台配置有尚未保存的修改，新建自定义平台将丢失这些修改，确定继续吗？');
      if (!ok) return;
    }
    setIsCreatingProvider(true);
    setConfirmDeleteProviderId('');
    setProviderFeedback(null);
    setProviderTestFeedback(null);
    setProviderFetchFeedback(null);
    setShowProviderApiKey(false);
    setCustomHeadersExpanded(false);
    setProviderModelTab('llm');
    setProviderModelFilter('');
    setNewCustomModelInput('');
    setDraftModels(EMPTY_MODELS);
    setProviderDraft({
      id: '',
      name: '',
      api_base: '',
      api_key: '',
      clear_api_key: false,
      llm_protocol: 'openai',
      image_protocol: '',
      capabilities: ['llm'],
      enabled: true,
      custom_headers: [],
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
        model: rawModel.trim(),
      });
      const data = res.data;
      if (data.success) {
        let message = data.message || '测试通过';
        if (cap === 'llm') {
          message = data.message || (data.response ? `连接成功：${data.response.slice(0, 60)}` : '对话连接测试成功');
        } else if (cap === 'embedding') {
          message =
            data.dimension !== undefined
              ? `知识库检索测试成功（向量维度 ${data.dimension}）`
              : (data.message || '知识库检索模型测试成功');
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
        void refreshTokenUsage();
      } else {
        setBindFeedback((prev) => ({
          ...prev,
          [cap]: {
            success: false,
            message: formatModelErrorMessage(data.error || data.message || '测试失败'),
          },
        }));
      }
    } catch (e: unknown) {
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: false, message: formatModelErrorMessage(e, '测试失败') },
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
              model: rawModel.trim(),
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
          [cap]: { success: false, message: formatModelErrorMessage(res.data.error || '保存失败') },
        }));
        return;
      }
      if (cap === 'image') {
        updatePreferences({
          defaultIllustrationSize: imgBindDraft.default_size,
          defaultRemoveWatermark: imgBindDraft.remove_watermark,
        });
      }
      // 仅局部同步当前保存的能力绑定，绝不冲掉另外两张卡片尚未保存的草稿
      await loadModelHub({ syncBindingCap: cap, syncEditorDraft: false });
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: true, message: '默认分配已保存并立即生效' },
      }));
    } catch (e: unknown) {
      setBindFeedback((prev) => ({
        ...prev,
        [cap]: { success: false, message: formatModelErrorMessage(e, '保存失败') },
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

  const handleAddCustomHeaderRow = () => {
    setCustomHeadersExpanded(true);
    setProviderDraft((prev) => ({
      ...prev,
      custom_headers: [
        ...prev.custom_headers,
        { id: `hdr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, key: '', value: '' },
      ],
    }));
  };

  const handleUpdateCustomHeaderRow = (rowId: string, field: 'key' | 'value', val: string) => {
    setProviderDraft((prev) => ({
      ...prev,
      custom_headers: prev.custom_headers.map((item) =>
        item.id === rowId ? { ...item, [field]: val } : item,
      ),
    }));
  };

  const handleRemoveCustomHeaderRow = (rowId: string) => {
    setProviderDraft((prev) => ({
      ...prev,
      custom_headers: prev.custom_headers.filter((item) => item.id !== rowId),
    }));
  };

  const handleTestProviderConnection = async (override?: { providerId?: string; apiKey?: string; apiBase?: string }) => {
    setProviderTestFeedback(null);
    const activeProvider = !isCreatingProvider
      ? hubProviders.find((p) => p.id === (override?.providerId || selectedProviderId)) || null
      : null;
    const rawBase = (override?.apiBase ?? providerDraft.api_base).trim();
    const urlError = validateHttpUrl(rawBase);
    if (urlError) {
      setProviderTestFeedback({ success: false, message: urlError });
      return;
    }
    const rawKey = (override?.apiKey ?? providerDraft.api_key).trim();
    if (!override && providerDraft.clear_api_key && !rawKey) {
      setProviderTestFeedback({
        success: false,
        message: '已标记清空密钥，当前不会复用旧密钥测试；请填写新密钥或点击「撤销」后再测试。',
      });
      return;
    }

    setProviderTesting(true);
    try {
      const customHeaders = entriesToHeadersRecord(providerDraft.custom_headers);
      const currentModels = isCreatingProvider ? draftModels : (activeProvider?.models || EMPTY_MODELS);
      const res = await llmApi.testModelProvider({
        provider_id: activeProvider?.id,
        api_base: rawBase,
        api_key: rawKey || undefined,
        llm_protocol: providerDraft.llm_protocol,
        model: currentModels.llm[0] || undefined,
        custom_headers: customHeaders,
      });
      const data = res.data;
      if (data.success) {
        setProviderTestFeedback({
          success: true,
          message: data.message || '连接测试通过，密钥有效',
          latencyMs: data.latency_ms,
        });
        void refreshTokenUsage();
      } else {
        setProviderTestFeedback({
          success: false,
          message: formatModelErrorMessage(data.error || data.message || '连接测试失败'),
          latencyMs: data.latency_ms,
        });
      }
    } catch (e: unknown) {
      setProviderTestFeedback({
        success: false,
        message: formatModelErrorMessage(e, '连接测试失败'),
      });
    } finally {
      setProviderTesting(false);
    }
  };

  const handleSaveProvider = async (options?: { testAfterSave?: boolean }) => {
    setProviderFeedback(null);
    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId) || null;
    if (providerDraft.capabilities.length === 0) {
      setProviderFeedback({ type: 'error', text: '请至少勾选一项支持的能力（对话 / 知识库检索 / AI 配图）' });
      return;
    }
    if ((isCreatingProvider || !activeProvider?.is_builtin) && !providerDraft.name.trim()) {
      setProviderFeedback({ type: 'error', text: '请填写平台名称' });
      return;
    }
    const urlError = validateHttpUrl(providerDraft.api_base);
    if (urlError) {
      setProviderFeedback({ type: 'error', text: urlError });
      return;
    }
    if (isCreatingProvider) {
      const idErr = validateCustomProviderId(providerDraft.id);
      if (idErr) {
        setProviderFeedback({ type: 'error', text: `平台标识格式有误：${idErr}` });
        return;
      }
    }

    const resolvedImageProtocol = providerDraft.capabilities.includes('image')
      ? providerDraft.image_protocol || 'openai_image'
      : '';
    const customHeaders = entriesToHeadersRecord(providerDraft.custom_headers);
    const shouldTestAfter = Boolean(
      options?.testAfterSave && !providerDraft.clear_api_key && (providerDraft.api_key.trim() || activeProvider?.has_api_key || Object.keys(customHeaders).length > 0),
    );
    const savedBase = providerDraft.api_base.trim();

    setProviderSaving(true);
    try {
      if (isCreatingProvider) {
        const cleanedId = providerDraft.id.trim().toLowerCase();
        const res = await llmApi.createModelProvider({
          ...(cleanedId ? { id: cleanedId } : {}),
          name: providerDraft.name.trim(),
          api_base: savedBase,
          api_key: providerDraft.api_key.trim(),
          llm_protocol: providerDraft.llm_protocol,
          image_protocol: resolvedImageProtocol,
          capabilities: providerDraft.capabilities,
          models: draftModels,
          enabled: providerDraft.enabled,
          custom_headers: customHeaders,
        });
        if (res.data?.success === false) {
          setProviderFeedback({ type: 'error', text: res.data.error || '创建平台失败' });
          return;
        }
        const createdId = res.data.provider?.id;
        setIsCreatingProvider(false);
        setDraftModels(EMPTY_MODELS);
        await loadModelHub({ selectProviderId: createdId, syncEditorDraft: true });
        const savedCount =
          (res.data.provider?.models?.llm?.length || 0) +
          (res.data.provider?.models?.embedding?.length || 0) +
          (res.data.provider?.models?.image?.length || 0);
        setProviderFeedback({
          type: 'success',
          text:
            savedCount > 0
              ? `自定义平台已创建并保存 ${savedCount} 个模型，可在上方「默认能力模型分配」中直接选用。`
              : '自定义平台已创建！可点击下方「拉取并分类模型」或手动添加模型。',
        });
      } else if (activeProvider) {
        const payload: UpdateModelProviderRequest = {
          ...(activeProvider.is_builtin ? {} : { name: providerDraft.name.trim() }),
          api_base: savedBase,
          llm_protocol: providerDraft.llm_protocol,
          image_protocol: resolvedImageProtocol,
          capabilities: providerDraft.capabilities,
          enabled: providerDraft.enabled,
          custom_headers: customHeaders,
          ...(providerDraft.clear_api_key
            ? { clear_api_key: true, api_key: '' }
            : { api_key: providerDraft.api_key.trim() }),
        };
        const res = await llmApi.updateModelProvider(activeProvider.id, payload);
        if (res.data?.success === false) {
          setProviderFeedback({ type: 'error', text: res.data.error || '保存平台配置失败' });
          return;
        }
        await loadModelHub({ selectProviderId: activeProvider.id, syncEditorDraft: true });
        setProviderFeedback({
          type: 'success',
          text: providerDraft.clear_api_key
            ? '已清空该平台的保存密钥'
            : '平台配置已保存并生效',
        });
        if (shouldTestAfter) {
          await handleTestProviderConnection({ providerId: activeProvider.id, apiBase: savedBase, apiKey: '' });
        }
      }
    } catch (e: unknown) {
      setProviderFeedback({ type: 'error', text: formatModelErrorMessage(e, '保存平台配置失败') });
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
      setProviderFeedback({ type: 'success', text: '自定义平台已删除' });
    } catch (e: unknown) {
      setProviderFeedback({ type: 'error', text: getApiErrorMessage(e, '删除平台失败') });
    } finally {
      setProviderDeleting(false);
    }
  };

  const handleFetchProviderModels = async () => {
    const activeProvider = !isCreatingProvider
      ? hubProviders.find((p) => p.id === selectedProviderId) || null
      : null;
    if (!isCreatingProvider && !activeProvider) return;

    const rawBase = providerDraft.api_base.trim();
    const urlError = validateHttpUrl(rawBase);
    if (urlError) {
      setProviderFetchFeedback({ type: 'error', text: urlError });
      return;
    }
    const unsavedKey = providerDraft.api_key.trim();
    if (providerDraft.clear_api_key && !unsavedKey) {
      setProviderFetchFeedback({
        type: 'error',
        text: '已标记清空密钥，当前不会复用旧密钥拉取模型；请填写新密钥或点击「撤销」后再试。',
      });
      return;
    }

    const customHeaders = entriesToHeadersRecord(providerDraft.custom_headers);
    setFetchingProviderModels(true);
    setProviderFetchFeedback(null);
    try {
      const res = isCreatingProvider
        ? await llmApi.fetchDraftProviderModels({
            api_base: rawBase || undefined,
            api_key: unsavedKey || undefined,
            llm_protocol: providerDraft.llm_protocol,
            kind: 'all',
            custom_headers: customHeaders,
          })
        : await llmApi.fetchProviderModels(activeProvider!.id, {
            api_base: rawBase || undefined,
            api_key: unsavedKey || undefined,
            llm_protocol: providerDraft.llm_protocol,
            kind: 'all',
            custom_headers: customHeaders,
          });
      if (!res.data.success) {
        setProviderFetchFeedback({
          type: 'error',
          text: formatModelErrorMessage(
            res.data.error || '拉取模型列表失败，若中转站不支持自动拉取，可在下方手动添加模型名称',
          ),
        });
        return;
      }
      const models = res.data.models || EMPTY_MODELS;
      const latencyText = typeof res.data.latency_ms === 'number' ? `（${res.data.latency_ms} ms）` : '';
      const totalCount =
        res.data.raw_total ?? (models.llm.length + models.embedding.length + models.image.length);
      if (isCreatingProvider) {
        setDraftModels({
          llm: Array.isArray(models.llm) ? models.llm : [],
          embedding: Array.isArray(models.embedding) ? models.embedding : [],
          image: Array.isArray(models.image) ? models.image : [],
        });
        setProviderFetchFeedback({
          type: 'success',
          text: `已拉取 ${totalCount} 个模型${latencyText}：对话 ${models.llm.length} · 知识库检索 ${models.embedding.length} · 配图 ${models.image.length}（点击「创建自定义平台」一并保存）`,
        });
      } else {
        // 用户填写了新 API Key 且未单独保存时，拉取成功后自动顺手持久化新密钥，避免随后点「设为默认」却没有密钥的陷阱
        let keyAutoSaved = false;
        if (unsavedKey) {
          try {
            await llmApi.updateModelProvider(activeProvider!.id, {
              api_key: unsavedKey,
              api_base: rawBase,
              llm_protocol: providerDraft.llm_protocol,
              custom_headers: customHeaders,
            });
            keyAutoSaved = true;
          } catch {
            // 若自动保存密钥失败，仍在下方提示用户手动保存
          }
        }
        await loadModelHub({
          selectProviderId: activeProvider!.id,
          syncEditorDraft: keyAutoSaved,
        });
        setProviderFetchFeedback({
          type: 'success',
          text: `${keyAutoSaved ? '已自动保存新密钥并拉取' : '已拉取'} ${totalCount} 个模型${latencyText}：对话 ${models.llm.length} · 知识库检索 ${models.embedding.length} · 配图 ${models.image.length}`,
        });
      }
    } catch (e: unknown) {
      setProviderFetchFeedback({
        type: 'error',
        text: formatModelErrorMessage(e, '拉取模型列表失败，可手动添加自定义模型名称'),
      });
    } finally {
      setFetchingProviderModels(false);
    }
  };

  const handleAddManualModelToProvider = async () => {
    const trimmed = newCustomModelInput.trim();
    if (!trimmed) return;
    if (isCreatingProvider) {
      const currentList = draftModels[providerModelTab] || [];
      if (currentList.includes(trimmed)) {
        setProviderFetchFeedback({ type: 'error', text: `「${trimmed}」已在当前分类列表中` });
        return;
      }
      setDraftModels((prev) => ({
        ...prev,
        [providerModelTab]: [trimmed, ...(prev[providerModelTab] || [])],
      }));
      setNewCustomModelInput('');
      setProviderFetchFeedback({
        type: 'success',
        text: `已添加模型「${trimmed}」到${CAPABILITY_META[providerModelTab].shortLabel}分类（创建供应商时一并保存）`,
      });
      return;
    }

    const activeProvider = hubProviders.find((p) => p.id === selectedProviderId);
    if (!activeProvider) return;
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
    if (isCreatingProvider) {
      setDraftModels((prev) => ({
        ...prev,
        [cap]: (prev[cap] || []).filter((m) => m !== modelId),
      }));
      return;
    }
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
      // 仅局部同步当前能力绑定，不覆盖另两张卡片的未保存草稿
      await loadModelHub({ syncBindingCap: cap, selectProviderId: activeProvider.id, syncEditorDraft: false });
      setProviderFetchFeedback({
        type: 'success',
        text: `已将 ${activeProvider.name} · ${modelId} 设为默认${CAPABILITY_META[cap].shortLabel}模型`,
      });
    } catch (e: unknown) {
      setProviderFetchFeedback({ type: 'error', text: formatModelErrorMessage(e, '设为默认失败') });
    } finally {
      setQuickBindingKey('');
    }
  };

  const handleTogglePermission = async (roleId: string, permissionId: string, currentlyAssigned: boolean) => {
    if (permMutationBusy) return;
    setPermMutationBusy(true);
    try {
      if (currentlyAssigned) {
        await rbacApi.removePermission(roleId, permissionId);
      } else {
        await rbacApi.assignPermissions(roleId, [permissionId]);
      }
      await loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, '权限操作失败') });
    } finally {
      setPermMutationBusy(false);
    }
  };

  const handleToggleCategoryPermissions = async (
    roleId: string,
    perms: RbacPermission[],
    allSelected: boolean,
  ) => {
    if (permMutationBusy) return;
    setPermMutationBusy(true);
    try {
      if (allSelected) {
        const assignedPerms = perms.filter((p) => selectedRolePermissionIds.has(p.id));
        for (const p of assignedPerms) {
          await rbacApi.removePermission(roleId, p.id);
        }
      } else {
        const missingIds = perms
          .filter((p) => !selectedRolePermissionIds.has(p.id))
          .map((p) => p.id);
        if (missingIds.length > 0) {
          await rbacApi.assignPermissions(roleId, missingIds);
        }
      }
      await loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, '批量调整分组权限失败') });
    } finally {
      setPermMutationBusy(false);
    }
  };

  const memberRoleObj = rbacRoles.find((r) => r.name === SYSTEM_ROLES.MEMBER);
  const adminRoleObj = rbacRoles.find((r) => r.name === SYSTEM_ROLES.ADMIN);
  const orderedSelectableRoles = [memberRoleObj, adminRoleObj].filter((r): r is RbacRole => Boolean(r));
  const userDialogRoles = orderedSelectableRoles.length > 0 ? orderedSelectableRoles : rbacRoles;

  const resolveDefaultMemberRoleIds = (): string[] => {
    if (memberRoleObj) return [memberRoleObj.id];
    if (userDialogRoles[0]) return [userDialogRoles[0].id];
    return [];
  };

  const resolveSingleRoleIdsForUser = (user: RbacUser): string[] => {
    const roles = user.roles || [];
    const hasAdmin =
      roles.some((r) => String(r.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN) ||
      String(user.role || '').toLowerCase() === SYSTEM_ROLES.ADMIN;
    if (hasAdmin && adminRoleObj) return [adminRoleObj.id];
    if (memberRoleObj) return [memberRoleObj.id];
    return roles[0] ? [roles[0].id] : resolveDefaultMemberRoleIds();
  };

  useEffect(() => {
    if (showCreateUserDialog && newUserRoleIds.length === 0 && userDialogRoles.length > 0) {
      const def = memberRoleObj ? [memberRoleObj.id] : [userDialogRoles[0].id];
      setNewUserRoleIds(def);
    }
  }, [showCreateUserDialog, newUserRoleIds.length, memberRoleObj, userDialogRoles]);

  const resetCreateUserDialog = useCallback(() => {
    setShowCreateUserDialog(false);
    setNewUserName('');
    setNewUserEmail('');
    setNewUserPassword('');
    setShowNewUserPassword(false);
    setNewUserRoleIds([]);
    setUserDialogError('');
  }, []);

  const closeEditUserDialog = useCallback(() => {
    setEditingUserId('');
    setEditUserName('');
    setEditUserEmail('');
    setEditUserPassword('');
    setShowEditUserPassword(false);
    setEditUserRoleIds([]);
    setConfirmUnbindFeishuId('');
    setUserDialogError('');
  }, []);

  useEffect(() => {
    if (!showCreateUserDialog && !editingUserId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !userSaving) {
        if (showCreateUserDialog) resetCreateUserDialog();
        if (editingUserId) closeEditUserDialog();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [showCreateUserDialog, editingUserId, userSaving, resetCreateUserDialog, closeEditUserDialog]);

  const handleCreateUser = async () => {
    const email = newUserEmail.trim();
    const name = newUserName.trim();
    if (!name) {
      setUserDialogError('请输入用户姓名');
      return;
    }
    if (!email || !EMAIL_FORMAT_REGEX.test(email)) {
      setUserDialogError('请输入格式有效的邮箱地址（例如 name@company.com）');
      return;
    }
    if (newUserPassword.length < 8) {
      setUserDialogError('登录密码长度至少需要 8 位字符');
      return;
    }
    setUserDialogError('');
    setUserSaving(true);
    try {
      const roleIds = newUserRoleIds.length > 0 ? [newUserRoleIds[0]] : resolveDefaultMemberRoleIds();
      await rbacApi.createUser({
        email,
        name,
        password: newUserPassword,
        role_ids: roleIds,
      });
      resetCreateUserDialog();
      setRbacMessage({ type: 'success', text: `用户「${name}」创建成功` });
      void loadRbacData();
    } catch (e: unknown) {
      setUserDialogError(getApiErrorMessage(e, '创建用户失败，请检查表单信息'));
    } finally {
      setUserSaving(false);
    }
  };

  const handleUpdateUser = async () => {
    const name = editUserName.trim();
    const email = editUserEmail.trim();
    if (!editingUserId) return;
    if (!name) {
      setUserDialogError('请输入用户姓名');
      return;
    }
    if (!email || !EMAIL_FORMAT_REGEX.test(email)) {
      setUserDialogError('请输入格式有效的邮箱地址');
      return;
    }
    if (editUserPassword.trim() && editUserPassword.length < 8) {
      setUserDialogError('重置的新密码长度至少需要 8 位字符');
      return;
    }
    const roleIds = editUserRoleIds.length > 0 ? [editUserRoleIds[0]] : resolveDefaultMemberRoleIds();
    const isEditingSelf = Boolean(currentUser?.id && editingUserId === currentUser.id);
    if (isEditingSelf && adminRoleObj && !roleIds.includes(adminRoleObj.id)) {
      setUserDialogError('不能将当前登录的管理员账号降级为普通成员，防止失去后台管理权限');
      return;
    }

    setUserDialogError('');
    setUserSaving(true);
    try {
      const payload: { name: string; email: string; role_ids: string[]; password?: string } = {
        name,
        email,
        role_ids: roleIds,
      };
      if (editUserPassword.trim()) {
        payload.password = editUserPassword;
      }
      await rbacApi.updateUser(editingUserId, payload);
      closeEditUserDialog();
      setRbacMessage({ type: 'success', text: `用户「${name}」信息已保存` });
      void loadRbacData();
    } catch (e: unknown) {
      setUserDialogError(getApiErrorMessage(e, '保存用户信息失败，请重试'));
    } finally {
      setUserSaving(false);
    }
  };

  const handleToggleUserActive = async (target: RbacUser) => {
    const nextActive = target.is_active === false;
    setUserActionBusyId(target.id);
    try {
      await rbacApi.updateUser(target.id, { is_active: nextActive });
      setRbacMessage({
        type: 'success',
        text: nextActive ? `已重新启用账号「${target.name}」` : `已停用账号「${target.name}」`,
      });
      void loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, nextActive ? '启用账号失败' : '停用账号失败') });
    } finally {
      setUserActionBusyId('');
    }
  };

  const handleUnbindFeishu = async (target: RbacUser) => {
    if (userActionBusyId) return;
    setUserActionBusyId(target.id);
    setUserDialogError('');
    try {
      await rbacApi.unbindUserIdentity(target.id, 'feishu');
      setConfirmUnbindFeishuId('');
      setRbacMessage({ type: 'success', text: `已解除「${target.name}」的飞书登录绑定并吊销旧会话` });
      void loadRbacData();
    } catch (e: unknown) {
      setUserDialogError(getApiErrorMessage(e, '解绑飞书身份失败'));
    } finally {
      setUserActionBusyId('');
    }
  };

  const handleDeleteUser = async (userId: string) => {
    if (userActionBusyId) return;
    setUserActionBusyId(userId);
    try {
      await rbacApi.deleteUser(userId);
      setDeleteConfirmId('');
      setRbacMessage({ type: 'success', text: '用户已删除' });
      void loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, '删除用户失败') });
    } finally {
      setUserActionBusyId('');
    }
  };

  const handleInitRbac = async () => {
    try {
      await rbacApi.initRbac();
      setRbacMessage({ type: 'success', text: '默认角色与权限初始化成功' });
      void loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, '初始化失败') });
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
  const selectedRoleUsers = selectedRole
    ? rbacUsers.filter((u) => (u.roles || []).some((r) => r.id === selectedRole.id))
    : [];

  const renderLLMTab = () => {
    const buildAvailableModelGroups = (cap: ModelCapability): ModelOptionGroup[] => {
      const groups: ModelOptionGroup[] = [];
      for (const p of hubProviders) {
        if (!p.enabled || !p.capabilities.includes(cap)) continue;
        if (!p.configured) continue;
        const modelList = Array.from(new Set((p.models?.[cap] || []).filter(Boolean)));
        if (modelList.length === 0) continue;
        groups.push({
          providerId: p.id,
          providerName: p.name,
          isBuiltin: p.is_builtin,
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

      const activeProvider = hubProviders.find((p) => p.id === opts.providerId) || null;
      const hasMeaningfulSelection = Boolean(
        opts.providerId &&
          (Boolean(opts.modelValue) || (cap === 'image' && Boolean(activeProvider?.configured))),
      );
      const selectedValue = hasMeaningfulSelection
        ? encodeBindingValue(opts.providerId, opts.modelValue)
        : '';
      const testingCap = bindTesting[cap];
      const savingCap = bindSaving[cap];
      const feedback = bindFeedback[cap];

      const currentFallbackLabel = (() => {
        if (!hasMeaningfulSelection) return '';
        const pName = activeProvider?.name || opts.providerId;
        return opts.modelValue ? `${pName} · ${opts.modelValue}（当前）` : `${pName}（当前）`;
      })();

      const statusBadge = (() => {
        if (!activeProvider || (cap !== 'image' && !opts.modelValue)) {
          return { text: cap === 'llm' ? '待配置（必填）' : '未配置（可选）', cls: 'bm-badge bm-badge-neutral' };
        }
        if (!activeProvider.enabled) {
          return { text: '平台已停用', cls: 'bm-badge bm-badge-danger' };
        }
        if (activeProvider.configured) {
          return { text: '已就绪', cls: 'bm-badge bm-badge-success' };
        }
        return { text: '待填写密钥', cls: 'bm-badge bm-badge-warning' };
      })();

      const isInvalidSelection = Boolean(
        hasMeaningfulSelection && (!activeProvider || !activeProvider.enabled || !activeProvider.configured),
      );

      return (
        <div
          className="bm-card"
          style={{
            padding: '18px 20px',
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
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
                  width: '32px',
                  height: '32px',
                  borderRadius: 'var(--radius-md)',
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
                    color: 'var(--color-text)',
                    margin: 0,
                    lineHeight: 1.35,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {opts.title}
                </h4>
                <p
                  style={{
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                    margin: '2px 0 0 0',
                    lineHeight: 1.35,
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
            <span className={statusBadge.cls} style={{ flexShrink: 0 }}>
              {statusBadge.text}
            </span>
          </div>

          {/* 统一可用模型选择器（下拉内置输入筛选）：三列同 Y 轴起点 */}
          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                minHeight: '22px',
                marginBottom: '6px',
                gap: '8px',
              }}
            >
              <label className="bm-label" style={{ marginBottom: 0, fontSize: '12px' }}>
                可用模型
              </label>
              {totalAvailableCount > 0 && (
                <span className="bm-badge bm-badge-neutral">{totalAvailableCount} 个可选</span>
              )}
            </div>

            <SearchableModelSelect
              ariaLabel={`${opts.title}可用模型`}
              value={selectedValue}
              groups={allGroups}
              fallbackLabel={currentFallbackLabel}
              isInvalidSelection={isInvalidSelection}
              placeholder="请选择可用模型"
              emptyPlaceholder="请先在下方平台填写密钥并拉取模型"
              emptyActionLabel="前往下方配置密钥"
              onEmptyAction={() =>
                providerPoolSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }
              searchPlaceholder="按平台或模型名称筛选..."
              onChange={(nextValue) => handleBindingSelectionChange(cap, nextValue)}
              renderProviderIcon={(pid, isBuiltin) => (
                <ProviderIcon providerId={pid} isBuiltin={isBuiltin} size={18} />
              )}
            />
          </div>

          {/* 统一高度单行辅助区：紧贴模型选择器且三列严格同水平线对齐 */}
          <div
            style={{
              minHeight: 'var(--control-height-sm)',
              display: 'flex',
              alignItems: 'center',
              marginTop: '10px',
              marginBottom: '14px',
            }}
          >
            {opts.middleExtra}
          </div>

          {/* 底部按钮行 + 反馈（严格单一主按钮层级） */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                onClick={() => void handleTestBinding(cap)}
                disabled={testingCap || savingCap}
                className="bm-btn bm-btn-secondary"
                style={{ flex: 1 }}
              >
                {testingCap ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : null}
                <span>{testingCap ? '测试中...' : opts.testLabel}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSaveBinding(cap)}
                disabled={savingCap || testingCap}
                className="bm-btn bm-btn-primary"
                style={{ flex: 1 }}
              >
                {savingCap ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={13} />}
                <span>{savingCap ? '保存中...' : '保存配置'}</span>
              </button>
            </div>

            {feedback && (
              <div
                className={`bm-callout ${feedback.success ? 'bm-callout-success' : 'bm-callout-danger'}`}
                style={{ padding: '8px 10px', fontSize: '12px', flexDirection: 'column', gap: '8px' }}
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
                        borderRadius: 'var(--radius-sm)',
                        border: '1px solid var(--color-success-border)',
                        background: 'var(--color-surface)',
                      }}
                    />
                    <span style={{ fontSize: '12px' }}>生图通道正常，已返回测试样图</span>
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
    const activeLlmProtoInfo =
      llmProtocols.find((p) => p.id === providerDraft.llm_protocol) || DEFAULT_LLM_PROTOCOLS[0];
    const urlGuide = getProtocolUrlGuide(providerDraft.llm_protocol, providerDraft.api_base);
    const customIdError = isCreatingProvider ? validateCustomProviderId(providerDraft.id) : null;
    const activeHeaderCount = providerDraft.custom_headers.filter(
      (h) => h.key.trim() && h.value.trim(),
    ).length;

    const currentProviderModels = isCreatingProvider
      ? draftModels
      : (selectedProvider?.models || EMPTY_MODELS);
    const providerCategoryModels = currentProviderModels[providerModelTab] || [];
    const providerModelKeyword = providerModelFilter.trim().toLowerCase();
    const filteredProviderCategoryModels = providerModelKeyword
      ? providerCategoryModels.filter((m) => m.toLowerCase().includes(providerModelKeyword))
      : providerCategoryModels;

    const boundLlmProvider = hubProviders.find((p) => p.id === hubBindings.llm.provider_id) || null;
    const hasReadyLlm = Boolean(
      boundLlmProvider &&
        boundLlmProvider.enabled &&
        boundLlmProvider.configured &&
        hubBindings.llm.model?.trim(),
    );
    const quickStartOptions = QUICK_START_PROVIDER_IDS.map((pid) =>
      hubProviders.find((p) => p.id === pid),
    ).filter((p): p is ModelProviderItem => Boolean(p));
    const activeQuickStartProvider =
      quickStartOptions.find((p) => p.id === quickStartProviderId) || quickStartOptions[0] || null;
    const activeQuickStartGuide = activeQuickStartProvider
      ? BUILTIN_PROVIDER_GUIDES[activeQuickStartProvider.id]
      : undefined;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        {hubError && (
          <div
            className="bm-callout bm-callout-danger"
            style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flex: '1 1 240px', minWidth: 0 }}>
              <AlertCircle size={15} /> {hubError}
            </span>
            <button
              type="button"
              onClick={() => void loadModelHub({ forceSyncBindings: true, syncEditorDraft: true })}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              重试
            </button>
          </div>
        )}

        {/* 新手快速开始引导卡：尚未配置任何可用对话模型时置顶展示，一步配通即可开写 */}
        {!hubLoading && !hasReadyLlm && activeQuickStartProvider && (
          <section
            className="bm-card bm-card-pad"
            style={{
              background: 'linear-gradient(135deg, #f8fbff 0%, #eff6ff 100%)',
              border: '1px solid var(--color-primary-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 320px' }}>
                <div
                  style={{
                    width: '34px',
                    height: '34px',
                    borderRadius: '10px',
                    background: 'var(--color-primary)',
                    color: '#ffffff',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <Sparkles size={17} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: 'var(--color-text)' }}>
                    快速开始：只需配置 1 个对话模型即可开始写标书
                  </h3>
                  <p style={{ margin: '3px 0 0', fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                    企业知识库检索与 AI 配图均为可选功能，后续按需开启即可。选择常用平台并粘贴 API Key，系统将自动拉取模型并完成默认配置。
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  handleStartCreateProvider();
                  providerPoolSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                className="bm-btn bm-btn-ghost bm-btn-sm"
                style={{ color: 'var(--color-primary)', flexShrink: 0 }}
              >
                <Plus size={13} />
                <span>使用自建中转站</span>
              </button>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(3, minmax(0, 1fr))',
                gap: '10px',
              }}
            >
              {quickStartOptions.map((p) => {
                const isPicked = activeQuickStartProvider.id === p.id;
                const guide = BUILTIN_PROVIDER_GUIDES[p.id];
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setQuickStartProviderId(p.id);
                      setQuickStartFeedback(null);
                    }}
                    style={{
                      textAlign: 'left',
                      padding: '11px 13px',
                      borderRadius: '10px',
                      cursor: 'pointer',
                      border: isPicked ? '1.5px solid var(--color-primary)' : '1px solid var(--color-border)',
                      background: isPicked ? '#ffffff' : 'rgba(255,255,255,0.72)',
                      boxShadow: isPicked ? '0 2px 8px rgba(37, 99, 235, 0.1)' : 'none',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '5px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                        <ProviderIcon providerId={p.id} isBuiltin={true} size={20} />
                        <span>{p.name}</span>
                      </span>
                      {p.id === 'siliconflow' && (
                        <span className="bm-badge bm-badge-primary" style={{ height: '18px', fontSize: '10.5px' }}>
                          一站式推荐
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', lineHeight: 1.45 }}>
                      {guide?.tagline || (typeof p.extra?.description === 'string' ? p.extra.description : '预置主流平台')}
                    </div>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: '1 1 280px', minWidth: 0 }}>
                <input
                  type={showQuickStartKey ? 'text' : 'password'}
                  value={quickStartApiKey}
                  onChange={(e) => {
                    setQuickStartApiKey(e.target.value);
                    if (quickStartFeedback) setQuickStartFeedback(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !quickStartBusy) {
                      e.preventDefault();
                      void handleQuickStartSetup();
                    }
                  }}
                  placeholder={
                    activeQuickStartProvider.has_api_key
                      ? `已保存密钥 (${activeQuickStartProvider.api_key_masked || '******'})，直接点右侧按钮即可启用`
                      : `粘贴「${activeQuickStartProvider.name}」的 API Key（sk-...）`
                  }
                  aria-label="快速配置 API Key"
                  className="bm-input"
                  style={{ background: '#ffffff', paddingRight: '36px' }}
                />
                <button
                  type="button"
                  onClick={() => setShowQuickStartKey((prev) => !prev)}
                  aria-label={showQuickStartKey ? '隐藏密钥' : '显示密钥'}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ position: 'absolute', right: '4px', top: '50%', transform: 'translateY(-50%)', width: '28px', height: '28px' }}
                >
                  {showQuickStartKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              <button
                type="button"
                onClick={() => void handleQuickStartSetup()}
                disabled={quickStartBusy || (!quickStartApiKey.trim() && !activeQuickStartProvider.has_api_key)}
                className="bm-btn bm-btn-primary"
                style={{ flexShrink: 0 }}
              >
                {quickStartBusy ? (
                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <Zap size={14} />
                )}
                <span>{quickStartBusy ? '正在验证并自动配置...' : '一键保存并启用 AI'}</span>
              </button>
              {activeQuickStartGuide?.keyUrl && (
                <button
                  type="button"
                  onClick={() => handleOpenBrowserUrl(activeQuickStartGuide.keyUrl)}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ flexShrink: 0 }}
                >
                  <ExternalLink size={12} />
                  <span>获取密钥</span>
                </button>
              )}
            </div>

            {quickStartFeedback && (
              <div
                className={`bm-callout ${
                  quickStartFeedback.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'
                }`}
                style={{ margin: 0, padding: '8px 12px', fontSize: '12px' }}
              >
                {quickStartFeedback.type === 'success' ? (
                  <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                ) : (
                  <XCircle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                )}
                <span>{quickStartFeedback.text}</span>
              </div>
            )}
          </section>
        )}

        {quickStartFeedback?.type === 'success' && hasReadyLlm && (
          <div
            className="bm-callout bm-callout-success"
            style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flex: '1 1 240px', minWidth: 0 }}>
              <CheckCircle2 size={15} /> {quickStartFeedback.text}
            </span>
            <button
              type="button"
              onClick={() => setQuickStartFeedback(null)}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              aria-label="关闭提示"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* 第一层：默认能力模型分配（3 列严格等高对齐纯白卡片） */}
        <section>
          <div className="bm-toolbar" style={{ marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
              <h3 className="bm-section-title">
                <Layers size={15} color="var(--color-primary)" />
                <span>默认能力模型分配</span>
              </h3>
              <span className="bm-section-meta">对话模型必填，知识库检索与 AI 配图按需选用</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {canViewUsage && (
                <button
                  type="button"
                  onClick={() => handleSelectTab('usage')}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  <BarChart3 size={12} />
                  <span>查看调用与用量统计</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void loadModelHub({ forceSyncBindings: false, syncEditorDraft: false })}
                disabled={hubLoading}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RefreshCw size={12} style={hubLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                <span>{hubLoading ? '刷新中...' : '刷新状态'}</span>
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
              gap: '16px',
              alignItems: 'stretch',
            }}
          >
            {renderBindingCard({
              cap: 'llm',
              title: '对话大模型',
              subtitle: '招标解读、大纲、正文与合规审查',
              icon: <Cpu size={16} color="var(--color-primary)" />,
              accentBg: 'var(--color-primary-light)',
              accentBorder: 'var(--color-primary-border)',
              testLabel: '测试连接',
              providerId: llmBindDraft.provider_id,
              modelValue: llmBindDraft.model,
              middleExtra: canManageAgents ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', width: '100%' }}>
                  <button
                    type="button"
                    onClick={() => handleSelectTab('agents')}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ padding: '0 8px', color: 'var(--color-primary)' }}
                  >
                    <Bot size={12} />
                    <span>智能体模型配置</span>
                    <ArrowRight size={11} />
                  </button>
                </div>
              ) : (
                <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                  写标书必备核心能力
                </span>
              ),
            })}

            {renderBindingCard({
              cap: 'embedding',
              title: '知识库资料检索（可选）',
              subtitle: '用于企业知识库资料检索与匹配',
              icon: <Database size={16} color="var(--color-success)" />,
              accentBg: 'var(--color-success-light)',
              accentBorder: 'var(--color-success-border)',
              testLabel: '测试检索模型',
              providerId: embBindDraft.provider_id,
              modelValue: embBindDraft.model,
              middleExtra: canAccessKnowledge ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', width: '100%' }}>
                  <button
                    type="button"
                    onClick={() => navigate('/knowledge')}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ padding: '0 8px', color: 'var(--color-primary)' }}
                  >
                    <BookOpen size={12} />
                    <span>前往知识库</span>
                    <ArrowRight size={11} />
                  </button>
                </div>
              ) : (
                <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                  使用企业知识库时按需配置
                </span>
              ),
            })}

            {renderBindingCard({
              cap: 'image',
              title: 'AI 自动配图（可选）',
              subtitle: '正文章节自动插图与预览生图',
              icon: <ImageIcon size={16} color="var(--color-text-body)" />,
              accentBg: 'var(--color-surface-muted)',
              accentBorder: 'var(--color-border)',
              testLabel: '测试生图',
              providerId: imgBindDraft.provider_id,
              modelValue: imgBindDraft.model,
              middleExtra: (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '10px',
                    width: '100%',
                  }}
                >
                  <select
                    aria-label="默认配图尺寸"
                    value={imgBindDraft.default_size}
                    onChange={(e) => setImgBindDraft((prev) => ({ ...prev, default_size: e.target.value }))}
                    className="bm-select bm-select-sm"
                    style={{ flex: 1, minWidth: 0 }}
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
                      color: 'var(--color-text-body)',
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
        </section>

        {/* 第二层：模型供应商管理（左右分栏） */}
        <section ref={providerPoolSectionRef}>
          <div className="bm-toolbar" style={{ marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <KeyRound size={15} color="var(--color-primary)" />
                <span>模型平台与密钥管理</span>
              </h3>
              <span className="bm-section-meta">内置主流平台仅需粘贴 API Key 即可使用，也可接入自定义中转站</span>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '296px minmax(0, 1fr)',
              gap: isMobile ? '14px' : '18px',
              alignItems: 'start',
            }}
          >
            {/* 左侧：供应商列表 + 新增自定义供应商（移动端为顶部紧凑横向选择器） */}
            <div className="bm-card bm-card-pad-sm" style={{ minWidth: 0 }}>
              <div className="bm-card-header" style={{ marginBottom: '12px' }}>
                <span className="bm-section-title" style={{ fontSize: '14px' }}>
                  <span>供应商列表</span>
                  <span className="bm-tab-count">{hubProviders.length}</span>
                </span>
                <button
                  type="button"
                  onClick={handleStartCreateProvider}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  <Plus size={13} />
                  <span>新增供应商</span>
                </button>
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
                    : { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '860px', overflowY: 'auto' }
                }
              >
                {hubProviders.map((p) => {
                  const isSelected = !isCreatingProvider && p.id === selectedProviderId;
                  const isBoundLlm = hubBindings.llm.provider_id === p.id;
                  const isBoundEmb = hubBindings.embedding.provider_id === p.id;
                  const isBoundImg = hubBindings.image.provider_id === p.id;
                  const dotColor = !p.enabled
                    ? 'var(--color-border-strong)'
                    : p.configured
                    ? 'var(--color-success)'
                    : 'var(--color-text-muted)';

                  return (
                    <div
                      key={p.id}
                      onClick={() => handleSelectProviderInPool(p.id)}
                      style={{
                        padding: isMobile ? '8px 10px' : '10px 12px',
                        borderRadius: 'var(--radius-md)',
                        cursor: 'pointer',
                        border: `1px solid ${isSelected ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                        borderLeft: isSelected
                          ? '3px solid var(--color-primary)'
                          : '1px solid var(--color-border)',
                        background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                        opacity: p.enabled ? 1 : 0.65,
                        transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                        ...(isMobile ? { minWidth: '196px', maxWidth: '230px', flexShrink: 0 } : {}),
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                          <ProviderIcon providerId={p.id} isBuiltin={p.is_builtin} size={24} />
                          <span
                            style={{
                              fontSize: '13px',
                              fontWeight: 600,
                              color: isSelected ? 'var(--color-primary-hover)' : 'var(--color-text)',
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
                            <span className="bm-badge bm-badge-neutral" style={{ height: '19px', fontSize: '11px' }}>
                              自定义
                            </span>
                          )}
                          {!p.enabled ? (
                            <span className="bm-badge bm-badge-danger" style={{ height: '19px', fontSize: '11px' }}>
                              停用
                            </span>
                          ) : p.configured ? (
                            <span className="bm-badge bm-badge-success" style={{ height: '19px', fontSize: '11px' }}>
                              已配置
                            </span>
                          ) : (
                            <span
                              title="未配置 Key"
                              style={{
                                width: '8px',
                                height: '8px',
                                borderRadius: '50%',
                                background: dotColor,
                                flexShrink: 0,
                              }}
                            />
                          )}
                        </div>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          gap: '4px',
                          flexWrap: 'wrap',
                          marginTop: '7px',
                          paddingLeft: isMobile ? 0 : '32px',
                        }}
                      >
                        {p.capabilities.map((cap) => {
                          const meta = CAPABILITY_META[cap];
                          const isDefaultBound =
                            (cap === 'llm' && isBoundLlm) ||
                            (cap === 'embedding' && isBoundEmb) ||
                            (cap === 'image' && isBoundImg);
                          return (
                            <span
                              key={cap}
                              className={`bm-badge ${isDefaultBound ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                              style={{ height: '20px', fontSize: '11px', padding: '0 7px' }}
                            >
                              {meta.shortLabel}
                              {isDefaultBound ? ' · 默认' : ''}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                {hubProviders.length === 0 && !hubLoading && (
                  <div className="bm-empty" style={{ padding: '24px 12px', fontSize: '12px' }}>
                    暂无供应商数据，请刷新或点击右上角「新增供应商」
                  </div>
                )}
              </div>
            </div>

            {/* 右侧：当前选中供应商详情编辑区 / 新建自定义供应商 */}
            <div className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              {!isCreatingProvider && !selectedProvider ? (
                <div className="bm-empty" style={{ padding: '56px 20px', fontSize: '13px' }}>
                  请从左侧选择一个供应商进行配置，或点击「新增供应商」
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
                  {/* 顶部名称 + 启用开关 + 删除按钮 */}
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      gap: '12px',
                      flexWrap: 'wrap',
                      borderBottom: '1px solid var(--color-border)',
                      paddingBottom: '14px',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: isMobile ? 0 : '220px' }}>
                      {isCreatingProvider ? (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1.2fr 1fr',
                            gap: '12px',
                            alignItems: 'start',
                          }}
                        >
                          <div>
                            <label className="bm-label" style={{ fontSize: '12px' }}>
                              自定义供应商名称
                            </label>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                              <ProviderIcon providerId="custom" isBuiltin={false} size={28} />
                              <input
                                type="text"
                                value={providerDraft.name}
                                onChange={(e) => setProviderDraft((prev) => ({ ...prev, name: e.target.value }))}
                                placeholder="例如：OpenRouter / NewAPI / 公司中转站"
                                className="bm-input"
                                style={{ fontWeight: 600 }}
                              />
                            </div>
                          </div>
                          <div>
                            <label className="bm-label" style={{ fontSize: '12px' }}>
                              供应商标识 ID（可选）
                            </label>
                            <input
                              type="text"
                              value={providerDraft.id}
                              onChange={(e) =>
                                setProviderDraft((prev) => ({
                                  ...prev,
                                  id: e.target.value.toLowerCase().replace(/\s+/g, '-'),
                                }))
                              }
                              placeholder="留空自动生成，如 openrouter / corp-gw"
                              className="bm-input"
                              style={{ fontFamily: 'var(--font-mono)', fontSize: '12.5px' }}
                            />
                            {customIdError ? (
                              <div style={{ fontSize: '11.5px', color: 'var(--color-danger)', marginTop: '4px' }}>
                                {customIdError}
                              </div>
                            ) : (
                              <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '4px' }}>
                                仅支持小写字母、数字、- 与 _，创建后不可修改
                              </div>
                            )}
                          </div>
                        </div>
                      ) : !selectedProvider?.is_builtin ? (
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                            <label className="bm-label" style={{ fontSize: '12px', marginBottom: 0 }}>
                              供应商名称
                            </label>
                            <span className="bm-badge bm-badge-neutral">自定义</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', maxWidth: '420px' }}>
                            <ProviderIcon
                              providerId={selectedProvider?.id || 'custom'}
                              isBuiltin={false}
                              size={28}
                            />
                            <input
                              type="text"
                              value={providerDraft.name}
                              onChange={(e) => setProviderDraft((prev) => ({ ...prev, name: e.target.value }))}
                              placeholder="例如：公司自建中转站 / OpenRouter / NewAPI"
                              className="bm-input"
                              style={{ fontWeight: 600 }}
                            />
                          </div>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <ProviderIcon providerId={selectedProvider.id} isBuiltin={true} size={32} />
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <h4 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)', margin: 0 }}>
                                {selectedProvider.name}
                              </h4>
                              <span className="bm-badge bm-badge-neutral">内置平台</span>
                              {BUILTIN_PROVIDER_GUIDES[selectedProvider.id]?.keyUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleOpenBrowserUrl(BUILTIN_PROVIDER_GUIDES[selectedProvider.id].keyUrl)
                                  }
                                  className="bm-btn bm-btn-ghost bm-btn-sm"
                                  style={{ height: '22px', padding: '0 6px', fontSize: '11.5px', color: 'var(--color-primary)' }}
                                >
                                  <ExternalLink size={11} />
                                  <span>官网获取密钥</span>
                                </button>
                              )}
                            </div>
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '3px', lineHeight: 1.45 }}>
                              {!selectedProvider.enabled
                                ? '该平台当前已停用，重新启用后方可在上方默认模型中选用'
                                : selectedProvider.configured
                                  ? '已就绪，可在上方默认模型中选用'
                                  : BUILTIN_PROVIDER_GUIDES[selectedProvider.id]?.tagline ||
                                    (typeof selectedProvider.extra?.description === 'string' && selectedProvider.extra.description) ||
                                    '粘贴 API Key 并点击「保存并测试」即可启用'}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      <label
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          cursor: providerTogglingEnabled ? 'wait' : 'pointer',
                          fontSize: '12px',
                          height: 'var(--control-height-sm)',
                          padding: '0 10px',
                          borderRadius: 'var(--radius-sm)',
                          border: `1px solid ${
                            providerDraft.enabled ? 'var(--color-success-border)' : 'var(--color-border)'
                          }`,
                          background: providerDraft.enabled
                            ? 'var(--color-success-light)'
                            : 'var(--color-surface-subtle)',
                          color: providerDraft.enabled
                            ? 'var(--color-success)'
                            : 'var(--color-text-secondary)',
                          fontWeight: 500,
                          opacity: providerTogglingEnabled ? 0.7 : 1,
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={providerDraft.enabled}
                          disabled={providerTogglingEnabled}
                          onChange={(e) => void handleToggleProviderEnabled(e.target.checked)}
                          style={{ width: '14px', height: '14px', cursor: providerTogglingEnabled ? 'wait' : 'pointer' }}
                        />
                        {providerTogglingEnabled ? '更新中...' : providerDraft.enabled ? '已启用' : '已停用'}
                      </label>

                      {isCreatingProvider && (
                        <button
                          type="button"
                          onClick={() => {
                            setIsCreatingProvider(false);
                            setDraftModels(EMPTY_MODELS);
                            setProviderTestFeedback(null);
                            setProviderFetchFeedback(null);
                            setProviderFeedback(null);
                            if (selectedProviderId) {
                              const existing = hubProviders.find((p) => p.id === selectedProviderId);
                              if (existing) {
                                setProviderDraft(createDraftFromProvider(existing));
                                setCustomHeadersExpanded(Object.keys(existing.custom_headers || {}).length > 0);
                                setProviderModelTab((cur) =>
                                  existing.capabilities.includes(cur) ? cur : (existing.capabilities[0] || 'llm'),
                                );
                              }
                            }
                          }}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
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
                              className="bm-btn bm-btn-danger bm-btn-sm"
                            >
                              {providerDeleting ? '删除中...' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteProviderId('')}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteProviderId(selectedProvider.id)}
                            className="bm-btn bm-btn-danger bm-btn-sm"
                          >
                            <Trash2 size={13} />
                            <span>删除</span>
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {/* 5 个内置平台主路径仅展示 API Key 输入框；自定义平台展示名称/能力/接口地址 + API Key */}
                  {(() => {
                    const isBuiltinView = !isCreatingProvider && Boolean(selectedProvider?.is_builtin);

                    const renderApiKeyField = () => (
                      <div>
                        <label className="bm-label" style={{ fontSize: '12px' }}>
                          API Key（平台密钥）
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
                              !isCreatingProvider && selectedProvider?.has_api_key && !providerDraft.clear_api_key
                                ? `已保存 (${selectedProvider.api_key_masked || '******'})，留空则保留已有密钥`
                                : providerDraft.llm_protocol === 'anthropic'
                                ? 'sk-ant-...'
                                : '粘贴平台生成的 API Key（sk-...）'
                            }
                            className="bm-input"
                            style={{ paddingRight: '36px' }}
                          />
                          <button
                            type="button"
                            onClick={() => setShowProviderApiKey((prev) => !prev)}
                            title={showProviderApiKey ? '隐藏密钥' : '显示输入'}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            style={{
                              position: 'absolute',
                              right: '4px',
                              top: '50%',
                              transform: 'translateY(-50%)',
                              width: '28px',
                              height: '28px',
                            }}
                          >
                            {showProviderApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>

                        {/* API Key 下方单行状态与操作栏 */}
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginTop: '6px',
                            minHeight: '22px',
                            gap: '8px',
                          }}
                        >
                          {!isCreatingProvider && selectedProvider?.has_api_key && !providerDraft.clear_api_key ? (
                            <>
                              <span className="bm-badge bm-badge-success">
                                已配置 {selectedProvider.api_key_masked ? `(${selectedProvider.api_key_masked})` : ''}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  setProviderDraft((prev) => ({ ...prev, api_key: '', clear_api_key: true }))
                                }
                                style={{
                                  fontSize: '12px',
                                  color: 'var(--color-danger)',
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
                              <span className="bm-badge bm-badge-warning">保存后将清空已保存密钥</span>
                              <button
                                type="button"
                                onClick={() => setProviderDraft((prev) => ({ ...prev, clear_api_key: false }))}
                                style={{
                                  fontSize: '12px',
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
                          ) : (
                            <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                              同一平台下的对话、知识库检索与 AI 配图共用此密钥
                            </span>
                          )}
                        </div>
                      </div>
                    );

                    const renderApiBaseField = () => (
                      <div>
                        <label className="bm-label" style={{ fontSize: '12px' }}>
                          接口地址（原 API Base URL）
                        </label>
                        <input
                          type="text"
                          value={providerDraft.api_base}
                          onChange={(e) => setProviderDraft((prev) => ({ ...prev, api_base: e.target.value }))}
                          placeholder={urlGuide.placeholder || activeLlmProtoInfo.default_base}
                          className="bm-input"
                        />
                        <div
                          style={{
                            fontSize: '11.5px',
                            color: 'var(--color-text-muted)',
                            marginTop: '5px',
                            lineHeight: 1.45,
                          }}
                        >
                          {urlGuide.hint}
                        </div>
                        {urlGuide.warning && (
                          <div
                            style={{
                              marginTop: '6px',
                              padding: '6px 9px',
                              borderRadius: 'var(--radius-sm)',
                              background: 'var(--color-warning-light)',
                              border: '1px solid var(--color-warning-border)',
                              color: 'var(--color-warning-hover)',
                              fontSize: '11.5px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                            }}
                          >
                            <span>{urlGuide.warning}</span>
                            {urlGuide.suggestedFix && (
                              <button
                                type="button"
                                onClick={() =>
                                  setProviderDraft((prev) => ({ ...prev, api_base: urlGuide.suggestedFix || prev.api_base }))
                                }
                                style={{
                                  fontSize: '11.5px',
                                  fontWeight: 600,
                                  color: 'var(--color-primary)',
                                  background: 'none',
                                  border: 'none',
                                  cursor: 'pointer',
                                  padding: 0,
                                  whiteSpace: 'nowrap',
                                  flexShrink: 0,
                                }}
                              >
                                自动修正
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );

                    const renderCapabilitiesCheckboxes = () => (
                      <div>
                        <label className="bm-label" style={{ fontSize: '12px' }}>
                          支持的能力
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
                                  height: 'var(--control-height-sm)',
                                  padding: '0 12px',
                                  borderRadius: 'var(--radius-md)',
                                  cursor: 'pointer',
                                  fontSize: '12.5px',
                                  fontWeight: checked ? 600 : 500,
                                  border: `1px solid ${
                                    checked ? 'var(--color-primary-border)' : 'var(--color-border-strong)'
                                  }`,
                                  background: checked ? 'var(--color-primary-light)' : 'var(--color-surface)',
                                  color: checked ? 'var(--color-primary-hover)' : 'var(--color-text-body)',
                                  userSelect: 'none',
                                  transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => handleToggleProviderCapability(cap)}
                                  style={{ width: '14px', height: '14px', cursor: 'pointer' }}
                                />
                                {meta.label}
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );

                    return (
                      <>
                        {isBuiltinView ? (
                          renderApiKeyField()
                        ) : (
                          <>
                            {renderCapabilitiesCheckboxes()}
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                                gap: '14px',
                                alignItems: 'start',
                              }}
                            >
                              {renderApiBaseField()}
                              {renderApiKeyField()}
                            </div>
                          </>
                        )}

                        {/* 主操作按钮行：内置平台主打「保存并测试」，自定义平台主打「保存/创建」+「测试连接」 */}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() =>
                                void handleSaveProvider({
                                  testAfterSave: isBuiltinView && !providerDraft.clear_api_key,
                                })
                              }
                              disabled={providerSaving || providerTesting || Boolean(customIdError)}
                              className="bm-btn bm-btn-primary"
                            >
                              {providerSaving || (isBuiltinView && providerTesting) ? (
                                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                              ) : (
                                <Save size={14} />
                              )}
                              <span>
                                {providerSaving
                                  ? '保存中...'
                                  : isCreatingProvider
                                  ? '创建自定义平台'
                                  : isBuiltinView
                                  ? providerDraft.clear_api_key
                                    ? '保存（清空密钥）'
                                    : '保存并测试'
                                  : '保存配置'}
                              </span>
                            </button>

                            {(!isBuiltinView || !providerDraft.clear_api_key) && (
                              <button
                                type="button"
                                onClick={() => void handleTestProviderConnection()}
                                disabled={providerTesting || providerSaving}
                                className="bm-btn bm-btn-secondary"
                              >
                                {providerTesting ? (
                                  <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                                ) : (
                                  <Zap size={14} />
                                )}
                                <span>{providerTesting ? '测试中...' : '仅测试连接'}</span>
                              </button>
                            )}

                            {providerFeedback && (
                              <div
                                className={`bm-callout ${
                                  providerFeedback.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'
                                }`}
                                style={{
                                  flex: 1,
                                  minWidth: isMobile ? 0 : '220px',
                                  padding: '7px 12px',
                                  fontSize: '12px',
                                  alignItems: 'center',
                                }}
                              >
                                {providerFeedback.type === 'success' ? (
                                  <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                                ) : (
                                  <XCircle size={14} style={{ flexShrink: 0 }} />
                                )}
                                <span>{providerFeedback.text}</span>
                              </div>
                            )}
                          </div>

                          {providerTestFeedback && (
                            <div
                              className={`bm-callout ${
                                providerTestFeedback.success ? 'bm-callout-success' : 'bm-callout-danger'
                              }`}
                              style={{
                                padding: '8px 12px',
                                fontSize: '12px',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '10px',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                                {providerTestFeedback.success ? (
                                  <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                                ) : (
                                  <XCircle size={14} style={{ flexShrink: 0 }} />
                                )}
                                <span style={{ wordBreak: 'break-word' }}>{providerTestFeedback.message}</span>
                              </div>
                              {typeof providerTestFeedback.latencyMs === 'number' && (
                                <span
                                  className={`bm-badge ${
                                    providerTestFeedback.success ? 'bm-badge-success' : 'bm-badge-danger'
                                  }`}
                                  style={{ fontFamily: 'var(--font-mono)', flexShrink: 0 }}
                                >
                                  {providerTestFeedback.latencyMs} ms
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        {/* 高级接口设置：内置平台默认全部折叠（含接口地址、支持能力、接口协议、自定义请求头） */}
                        <details
                          key={`adv-proto-${isCreatingProvider ? 'new' : selectedProvider?.id || 'none'}`}
                          open={!isBuiltinView && (activeHeaderCount > 0 || providerDraft.llm_protocol !== 'openai')}
                          style={{
                            border: '1px solid var(--color-border)',
                            borderRadius: 'var(--radius-md)',
                            background: 'var(--color-surface-subtle)',
                            padding: '10px 12px',
                          }}
                        >
                          <summary
                            style={{
                              fontSize: '12.5px',
                              fontWeight: 600,
                              color: 'var(--color-text-secondary)',
                              cursor: 'pointer',
                              userSelect: 'none',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              flexWrap: 'wrap',
                            }}
                          >
                            <SlidersHorizontal size={13} color="var(--color-primary)" />
                            <span>
                              {isBuiltinView
                                ? '高级接口设置（内置平台已预配，一般无需修改）'
                                : '高级接口设置（接口协议与自定义请求头，一般无需修改）'}
                            </span>
                            {activeHeaderCount > 0 && (
                              <span className="bm-badge bm-badge-primary" style={{ height: '19px', fontSize: '11px' }}>
                                自定义请求头 {activeHeaderCount} 项
                              </span>
                            )}
                          </summary>

                          <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            {isBuiltinView && (
                              <>
                                {renderApiBaseField()}
                                {renderCapabilitiesCheckboxes()}
                              </>
                            )}

                            {(providerDraft.capabilities.includes('llm') || providerDraft.capabilities.includes('image')) && (
                              <div
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns:
                                    !isMobile &&
                                    providerDraft.capabilities.includes('llm') &&
                                    providerDraft.capabilities.includes('image')
                                      ? '1fr 1fr'
                                      : 'minmax(0, 1fr)',
                                  gap: '12px',
                                }}
                              >
                                {providerDraft.capabilities.includes('llm') && (
                                  <div>
                                    <label className="bm-label" style={{ fontSize: '12px' }}>
                                      对话接口协议
                                    </label>
                                    <select
                                      value={providerDraft.llm_protocol}
                                      onChange={(e) =>
                                        setProviderDraft((prev) => ({
                                          ...prev,
                                          llm_protocol: normalizeLlmProtocol(e.target.value),
                                        }))
                                      }
                                      className="bm-select bm-select-sm"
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
                                    <label className="bm-label" style={{ fontSize: '12px' }}>
                                      配图接口协议
                                    </label>
                                    <select
                                      value={providerDraft.image_protocol || 'openai_image'}
                                      onChange={(e) =>
                                        setProviderDraft((prev) => ({
                                          ...prev,
                                          image_protocol: e.target.value,
                                        }))
                                      }
                                      className="bm-select bm-select-sm"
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

                            <div
                              style={{
                                paddingTop: '10px',
                                borderTop: '1px solid var(--color-border)',
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '8px',
                                }}
                              >
                                <button
                                  type="button"
                                  onClick={() => setCustomHeadersExpanded((prev) => !prev)}
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    background: 'none',
                                    border: 'none',
                                    padding: 0,
                                    cursor: 'pointer',
                                    fontSize: '12px',
                                    fontWeight: 600,
                                    color: 'var(--color-text)',
                                  }}
                                >
                                  {customHeadersExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  <span>自定义请求头（可选）</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={handleAddCustomHeaderRow}
                                  className="bm-btn bm-btn-ghost bm-btn-sm"
                                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px', color: 'var(--color-primary)' }}
                                >
                                  <Plus size={12} />
                                  <span>添加请求头</span>
                                </button>
                              </div>

                              {customHeadersExpanded && (
                                <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                                  {providerDraft.custom_headers.length === 0 ? (
                                    <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                                      暂未添加，仅代理或中转站要求附加额外鉴权头时才需填写。
                                    </div>
                                  ) : (
                                    providerDraft.custom_headers.map((entry) => (
                                      <div
                                        key={entry.id}
                                        style={{
                                          display: 'grid',
                                          gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1.4fr auto',
                                          gap: '8px',
                                          alignItems: 'center',
                                          ...(isMobile
                                            ? {
                                                padding: '8px',
                                                borderRadius: 'var(--radius-sm)',
                                                background: 'var(--color-surface)',
                                                border: '1px solid var(--color-border)',
                                              }
                                            : {}),
                                        }}
                                      >
                                        <input
                                          type="text"
                                          value={entry.key}
                                          onChange={(e) => handleUpdateCustomHeaderRow(entry.id, 'key', e.target.value)}
                                          placeholder="请求头名称，如 X-Title"
                                          className="bm-input bm-input-sm"
                                          style={{ fontFamily: 'var(--font-mono)', fontSize: '12px' }}
                                        />
                                        <input
                                          type="text"
                                          value={entry.value}
                                          onChange={(e) => handleUpdateCustomHeaderRow(entry.id, 'value', e.target.value)}
                                          placeholder="请求头内容"
                                          className="bm-input bm-input-sm"
                                          style={{ fontFamily: 'var(--font-mono)', fontSize: '12px' }}
                                        />
                                        <button
                                          type="button"
                                          onClick={() => handleRemoveCustomHeaderRow(entry.id)}
                                          title="移除该请求头"
                                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                                          style={{
                                            width: '28px',
                                            height: '28px',
                                            color: 'var(--color-danger)',
                                            justifySelf: isMobile ? 'end' : undefined,
                                          }}
                                        >
                                          <Trash2 size={13} />
                                        </button>
                                      </div>
                                    ))
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </details>
                      </>
                    );
                  })()}

                  {/* 模型拉取与分类展示区（已有模型时默认折叠为摘要栏，按需展开拉取或增删） */}
                  {(isCreatingProvider || selectedProvider) && (() => {
                    const llmCount = (currentProviderModels.llm || []).length;
                    const embCount = (currentProviderModels.embedding || []).length;
                    const imgCount = (currentProviderModels.image || []).length;
                    const totalProviderModels = llmCount + embCount + imgCount;
                    const isModelsPanelOpen =
                      showProviderModelsPanel || isCreatingProvider || totalProviderModels === 0;

                    return (
                    <div
                      style={{
                        borderTop: '1px solid var(--color-border)',
                        paddingTop: '16px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px',
                      }}
                    >
                      <div className="bm-toolbar">
                        <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                          <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                            可用模型清单管理（对话 {llmCount} · 知识库检索 {embCount} · 配图 {imgCount}）
                          </div>
                          <div className="bm-section-meta" style={{ marginTop: '2px' }}>
                            一键拉取该平台可用模型并自动分类，也可手动补充模型名称
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            onClick={() => {
                              setShowProviderModelsPanel(true);
                              void handleFetchProviderModels();
                            }}
                            disabled={fetchingProviderModels}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                          >
                            <RefreshCw
                              size={13}
                              style={fetchingProviderModels ? { animation: 'spin 1s linear infinite' } : undefined}
                            />
                            <span>{fetchingProviderModels ? '拉取并分类中...' : '拉取并分类模型'}</span>
                          </button>
                          {!isCreatingProvider && totalProviderModels > 0 && (
                            <button
                              type="button"
                              onClick={() => setShowProviderModelsPanel((prev) => !prev)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              {isModelsPanelOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                              <span>{isModelsPanelOpen ? '收起' : '展开拉取或增删模型'}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {providerFetchFeedback && (
                        <div
                          className={`bm-callout ${
                            providerFetchFeedback.type === 'success' ? 'bm-callout-info' : 'bm-callout-danger'
                          }`}
                          style={{ padding: '8px 12px', fontSize: '12px' }}
                        >
                          <span>{providerFetchFeedback.text}</span>
                        </div>
                      )}

                      {isModelsPanelOpen && (
                        <>
                      {/* 分类子标签页：统一 .bm-segmented + 筛选框 */}
                      <div className="bm-toolbar">
                        <div
                          className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
                          role="tablist"
                          aria-label="模型能力分类"
                          style={isMobile ? { maxWidth: '100%' } : undefined}
                        >
                          {(['llm', 'embedding', 'image'] as ModelCapability[]).map((cap) => {
                            const active = providerModelTab === cap;
                            const meta = CAPABILITY_META[cap];
                            const count = (currentProviderModels[cap] || []).length;
                            return (
                              <button
                                key={cap}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => {
                                  setProviderModelTab(cap);
                                  setProviderModelFilter('');
                                }}
                                className={`bm-segmented-item${active ? ' is-active' : ''}`}
                              >
                                <span>{meta.shortLabel}</span>
                                <span className="bm-tab-count">{count}</span>
                              </button>
                            );
                          })}
                        </div>

                        <div
                          className="bm-search-box"
                          style={{
                            minWidth: isMobile ? 0 : '180px',
                            flex: isMobile ? '1 1 100%' : '0 1 240px',
                            position: 'relative',
                          }}
                        >
                          <span className="bm-search-icon">
                            <Search size={13} />
                          </span>
                          <input
                            type="text"
                            value={providerModelFilter}
                            onChange={(e) => setProviderModelFilter(e.target.value)}
                            placeholder={`筛选${CAPABILITY_META[providerModelTab].shortLabel}模型...`}
                            className="bm-input bm-input-sm"
                            style={{ paddingRight: providerModelFilter ? '28px' : undefined }}
                          />
                          {providerModelFilter && (
                            <button
                              type="button"
                              onClick={() => setProviderModelFilter('')}
                              aria-label="清空筛选"
                              title="清空筛选"
                              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              style={{
                                position: 'absolute',
                                right: '3px',
                                top: '50%',
                                transform: 'translateY(-50%)',
                                width: '22px',
                                height: '22px',
                              }}
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* 手动添加自定义模型 ID 到当前分类 */}
                      <div style={{ display: 'flex', gap: '8px', flexWrap: isMobile ? 'wrap' : undefined }}>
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
                          className="bm-input bm-input-sm"
                          style={{ flex: 1, minWidth: isMobile ? '160px' : 0 }}
                        />
                        <button
                          type="button"
                          onClick={() => void handleAddManualModelToProvider()}
                          disabled={mutatingModelList || !newCustomModelInput.trim()}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <Plus size={13} />
                          <span>添加模型</span>
                        </button>
                      </div>

                      {/* 模型列表 */}
                      {filteredProviderCategoryModels.length > 0 ? (
                        <div
                          style={{
                            maxHeight: '250px',
                            overflowY: 'auto',
                            border: '1px solid var(--color-border)',
                            borderRadius: 'var(--radius-md)',
                            background: 'var(--color-surface-subtle)',
                            padding: '6px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '4px',
                          }}
                        >
                          {filteredProviderCategoryModels.map((modelId) => {
                            const currentBinding = hubBindings[providerModelTab];
                            const isCurrentDefault =
                              !isCreatingProvider &&
                              Boolean(selectedProvider) &&
                              currentBinding.provider_id === selectedProvider?.id &&
                              currentBinding.model === modelId;
                            const isBindingThis = quickBindingKey === `${providerModelTab}:${modelId}`;

                            return (
                              <div
                                key={modelId}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '8px',
                                  padding: '6px 10px',
                                  borderRadius: 'var(--radius-sm)',
                                  background: 'var(--color-surface)',
                                  border: `1px solid ${
                                    isCurrentDefault ? 'var(--color-primary-border)' : 'var(--color-border)'
                                  }`,
                                }}
                              >
                                <code
                                  style={{
                                    fontSize: '12px',
                                    color: 'var(--color-text)',
                                    fontFamily: 'var(--font-mono)',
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
                                  {!isCreatingProvider && (
                                    isCurrentDefault ? (
                                      <span className="bm-badge bm-badge-primary">
                                        <Check size={11} /> 当前默认
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => void handleQuickBindModel(providerModelTab, modelId)}
                                        disabled={Boolean(quickBindingKey)}
                                        className="bm-btn bm-btn-secondary bm-btn-sm"
                                        style={{ height: '26px', padding: '0 8px' }}
                                      >
                                        <Star size={11} />
                                        <span>{isBindingThis ? '设置中...' : '设为默认'}</span>
                                      </button>
                                    )
                                  )}
                                  <button
                                    type="button"
                                    title="从列表移除"
                                    onClick={() => void handleRemoveModelFromProvider(providerModelTab, modelId)}
                                    disabled={mutatingModelList}
                                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                                    style={{ width: '26px', height: '26px' }}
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
                          className="bm-empty"
                          style={{
                            padding: '22px 12px',
                            background: 'var(--color-surface-subtle)',
                            border: '1px dashed var(--color-border-strong)',
                            borderRadius: 'var(--radius-md)',
                            fontSize: '12px',
                          }}
                        >
                          {providerCategoryModels.length === 0
                            ? `暂无${CAPABILITY_META[providerModelTab].shortLabel}模型，可拉取或手动添加`
                            : `未找到包含「${providerModelFilter}」的${CAPABILITY_META[providerModelTab].shortLabel}模型`}
                        </div>
                      )}
                        </>
                      )}
                    </div>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    );
  };

  // 独立标签页：模型调用与用量统计（大语言 / 向量 / AI 生图严格分类型与单位计量）
  const renderUsageTab = () => {
          const llmStats = tokenUsage?.by_capability?.llm ?? {
            requests: tokenUsage?.total_requests ?? 0,
            stream_requests: 0,
            prompt_tokens: tokenUsage?.total_prompt_tokens ?? 0,
            completion_tokens: tokenUsage?.total_completion_tokens ?? 0,
            total_tokens: tokenUsage?.total_tokens ?? 0,
            estimated_requests: 0,
            total_latency_ms: 0,
            avg_latency_ms: 0,
          };
          const embStats = tokenUsage?.by_capability?.embedding ?? {
            requests: 0,
            input_texts: 0,
            prompt_tokens: 0,
            total_tokens: 0,
            estimated_requests: 0,
            total_latency_ms: 0,
            avg_latency_ms: 0,
          };
          const imgStats = tokenUsage?.by_capability?.image ?? {
            requests: 0,
            images_generated: 0,
            total_tokens: 0,
            sizes: {},
            total_latency_ms: 0,
            avg_latency_ms: 0,
          };
          const allModels: ModelUsageModelItem[] = Array.isArray(tokenUsage?.models) ? tokenUsage.models : [];
          const recentCalls: ModelUsageRecentCallItem[] = Array.isArray(tokenUsage?.recent_calls)
            ? tokenUsage.recent_calls
            : [];
          const totalCalls =
            tokenUsage?.overview?.total_calls ?? llmStats.requests + embStats.requests + imgStats.requests;
          const totalTokensCombined = llmStats.total_tokens + embStats.total_tokens;

          const llmModelsCount = allModels.filter((m) => m.capability === 'llm').length;
          const embModelsCount = allModels.filter((m) => m.capability === 'embedding').length;
          const imgModelsCount = allModels.filter((m) => m.capability === 'image').length;
          const filteredModels =
            usageCapabilityFilter === 'all'
              ? allModels
              : allModels.filter((m) => m.capability === usageCapabilityFilter);

          const embDims = Array.from(
            new Set(
              allModels
                .filter((m) => m.capability === 'embedding' && m.dimension > 0)
                .map((m) => m.dimension),
            ),
          );
          const imgSizesText = formatImageSizeSummary(imgStats.sizes);
          const llmWanHint = formatTokenWanHint(llmStats.total_tokens);
          const embWanHint = formatTokenWanHint(embStats.total_tokens);

          const usageCapTabs: Array<{ id: 'all' | ModelCapability; label: string; count: number }> = [
            { id: 'all', label: '全部模型', count: allModels.length },
            { id: 'llm', label: '对话写作模型', count: llmModelsCount },
            { id: 'embedding', label: '知识库检索模型', count: embModelsCount },
            { id: 'image', label: 'AI 配图模型', count: imgModelsCount },
          ];

          return (
            <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {usageError && (
                <div
                  className="bm-callout bm-callout-danger"
                  style={{ alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flex: '1 1 240px', minWidth: 0 }}>
                    <AlertCircle size={15} /> {usageError}
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshTokenUsage()}
                    disabled={usageLoading}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    重试
                  </button>
                </div>
              )}

              {/* 顶部标题与操作栏 */}
              <div className="bm-head">
                <div className="bm-head-row">
                  <div className="bm-head-title">
                    <h3 className="bm-section-title" style={{ margin: 0 }}>
                      <BarChart3 size={15} color="var(--color-primary)" />
                      <span>模型调用与用量统计</span>
                    </h3>
                  </div>

                  <div className="bm-head-actions">
                    <button
                      type="button"
                      onClick={() => void refreshTokenUsage()}
                      disabled={usageLoading}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      {usageLoading ? (
                        <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                      ) : (
                        <RefreshCw size={13} />
                      )}
                      <span>刷新统计</span>
                    </button>
                    {canManageLlm && (confirmResetUsage ? (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <button
                          type="button"
                          onClick={() => void handleResetTokenUsage()}
                          disabled={usageResetting}
                          className="bm-btn bm-btn-sm"
                          style={{
                            background: '#dc2626',
                            color: '#ffffff',
                            borderColor: '#dc2626',
                          }}
                        >
                          {usageResetting ? (
                            <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                          ) : (
                            <Trash2 size={13} />
                          )}
                          <span>确认清空</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmResetUsage(false)}
                          disabled={usageResetting}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmResetUsage(true)}
                        disabled={usageResetting || totalCalls === 0}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                        title={totalCalls === 0 ? '当前无统计数据可清空' : '清零所有模型调用累计记录'}
                      >
                        <Trash2 size={13} />
                        <span>清空统计</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="bm-head-meta">
                  <span
                    style={{
                      fontSize: '11.5px',
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: 'var(--color-surface-subtle)',
                      border: '1px solid var(--color-border)',
                      color: 'var(--color-text-secondary)',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    累计调用 {totalCalls.toLocaleString()} 次
                  </span>
                  <span
                    style={{
                      fontSize: '11.5px',
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: CAPABILITY_META.llm.bg,
                      border: `1px solid ${CAPABILITY_META.llm.border}`,
                      color: CAPABILITY_META.llm.color,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    语言+向量 {totalTokensCombined.toLocaleString()} Tokens
                  </span>
                  <span
                    style={{
                      fontSize: '11.5px',
                      padding: '2px 8px',
                      borderRadius: '999px',
                      background: CAPABILITY_META.image.bg,
                      border: `1px solid ${CAPABILITY_META.image.border}`,
                      color: CAPABILITY_META.image.color,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    AI 生图 {imgStats.images_generated.toLocaleString()} 张
                  </span>
                </div>

                <div
                  style={{
                    fontSize: '12px',
                    color: 'var(--color-text-muted)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '12px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    按大语言模型（Tokens）、向量模型（文本段数 / Tokens）、AI 生图（张数 / 尺寸）独立计量，本地持久化保存
                  </span>
                  {tokenUsage?.since_at && (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontVariantNumeric: 'tabular-nums' }}>
                      <Clock size={12} />
                      统计起始：{formatUsageTime(tokenUsage.since_at)}
                    </span>
                  )}
                </div>
              </div>

              {/* 第一层：三大能力分类卡片（大语言 / 向量 / AI 生图） */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                  gap: '12px',
                }}
              >
                {/* 卡片 1：大语言模型 (LLM) */}
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-surface-subtle)',
                    border: `1px solid ${CAPABILITY_META.llm.border}`,
                    borderTop: `3px solid ${CAPABILITY_META.llm.activeBg}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '13px',
                        fontWeight: 600,
                        color: CAPABILITY_META.llm.color,
                      }}
                    >
                      <Bot size={15} />
                      <span>大语言模型 (LLM)</span>
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '2px 7px',
                        borderRadius: '999px',
                        background: CAPABILITY_META.llm.bg,
                        color: CAPABILITY_META.llm.color,
                        fontWeight: 600,
                      }}
                    >
                      单位：Tokens / 次
                    </span>
                  </div>

                  <div>
                    <div
                      style={{
                        fontSize: '20px',
                        fontWeight: 700,
                        color: 'var(--color-text)',
                        fontVariantNumeric: 'tabular-nums',
                        lineHeight: 1.25,
                      }}
                    >
                      {llmStats.total_tokens.toLocaleString()}{' '}
                      <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>
                        Tokens
                      </span>
                    </div>
                    {llmWanHint && (
                      <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                        {llmWanHint}
                      </div>
                    )}
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                      gap: '6px 12px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--color-border)',
                      fontSize: '12px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>调用次数</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {llmStats.requests.toLocaleString()} 次
                        {llmStats.stream_requests > 0 && (
                          <span style={{ fontWeight: 400, color: 'var(--color-text-muted)', fontSize: '11px' }}>
                            {' '}（流式 {llmStats.stream_requests.toLocaleString()} 次）
                          </span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>平均耗时</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {formatAvgLatency(llmStats.avg_latency_ms, '次')}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>输入阅读 (Prompt)</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {llmStats.prompt_tokens.toLocaleString()} Tokens
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>生成输出 (Completion)</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {llmStats.completion_tokens.toLocaleString()} Tokens
                      </div>
                    </div>
                  </div>
                  {llmStats.estimated_requests > 0 && (
                    <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                      注：其中 {llmStats.estimated_requests} 次接口未返回原生 usage，已按文本长度估算
                    </div>
                  )}
                </div>

                {/* 卡片 2：向量模型 (Embedding) */}
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-surface-subtle)',
                    border: `1px solid ${CAPABILITY_META.embedding.border}`,
                    borderTop: `3px solid ${CAPABILITY_META.embedding.activeBg}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '13px',
                        fontWeight: 600,
                        color: CAPABILITY_META.embedding.color,
                      }}
                    >
                      <Database size={15} />
                      <span>知识库检索模型</span>
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '2px 7px',
                        borderRadius: '999px',
                        background: CAPABILITY_META.embedding.bg,
                        color: CAPABILITY_META.embedding.color,
                        fontWeight: 600,
                      }}
                    >
                      单位：Tokens / 段
                    </span>
                  </div>

                  <div>
                    <div
                      style={{
                        fontSize: '20px',
                        fontWeight: 700,
                        color: 'var(--color-text)',
                        fontVariantNumeric: 'tabular-nums',
                        lineHeight: 1.25,
                      }}
                    >
                      {embStats.total_tokens.toLocaleString()}{' '}
                      <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>
                        Tokens
                      </span>
                    </div>
                    {embWanHint && (
                      <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                        {embWanHint}
                      </div>
                    )}
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                      gap: '6px 12px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--color-border)',
                      fontSize: '12px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>请求批次</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {embStats.requests.toLocaleString()} 次
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>向量化文本</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {embStats.input_texts.toLocaleString()} 段
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>向量维度</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {embDims.length > 0 ? embDims.map((d) => `${d} 维`).join(' / ') : '—'}
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>平均耗时</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {formatAvgLatency(embStats.avg_latency_ms, '次')}
                      </div>
                    </div>
                  </div>
                  {embStats.estimated_requests > 0 && (
                    <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                      注：其中 {embStats.estimated_requests} 批接口未返回原生 usage，已按文本长度估算
                    </div>
                  )}
                </div>

                {/* 卡片 3：AI 生图模型 (文生图) */}
                <div
                  style={{
                    padding: '14px 16px',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-surface-subtle)',
                    border: `1px solid ${CAPABILITY_META.image.border}`,
                    borderTop: `3px solid ${CAPABILITY_META.image.activeBg}`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '13px',
                        fontWeight: 600,
                        color: CAPABILITY_META.image.color,
                      }}
                    >
                      <ImageIcon size={15} />
                      <span>AI 生图模型 (文生图)</span>
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        padding: '2px 7px',
                        borderRadius: '999px',
                        background: CAPABILITY_META.image.bg,
                        color: CAPABILITY_META.image.color,
                        fontWeight: 600,
                      }}
                    >
                      单位：张 / 分辨率
                    </span>
                  </div>

                  <div>
                    <div
                      style={{
                        fontSize: '20px',
                        fontWeight: 700,
                        color: 'var(--color-text)',
                        fontVariantNumeric: 'tabular-nums',
                        lineHeight: 1.25,
                      }}
                    >
                      {imgStats.images_generated.toLocaleString()}{' '}
                      <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>
                        张
                      </span>
                    </div>
                    {imgStats.total_tokens > 0 && (
                      <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '2px' }}>
                        附带图像 Token：{imgStats.total_tokens.toLocaleString()} Tokens
                      </div>
                    )}
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
                      gap: '6px 12px',
                      paddingTop: '8px',
                      borderTop: '1px solid var(--color-border)',
                      fontSize: '12px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>生图调用</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {imgStats.requests.toLocaleString()} 次
                      </div>
                    </div>
                    <div>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>平均耗时</div>
                      <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                        {formatAvgLatency(imgStats.avg_latency_ms, '张')}
                      </div>
                    </div>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <div style={{ color: 'var(--color-text-muted)', fontSize: '11px' }}>生成尺寸分布</div>
                      <div
                        style={{
                          fontWeight: 500,
                          color: imgSizesText ? 'var(--color-text)' : 'var(--color-text-muted)',
                          wordBreak: 'break-word',
                        }}
                      >
                        {imgSizesText || '暂无生图记录'}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* 第二层：按具体模型与供应商明细 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                    按模型与供应商明细
                  </div>
                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '3px',
                      borderRadius: 'var(--radius-md)',
                      background: 'var(--color-surface-subtle)',
                      border: '1px solid var(--color-border)',
                      flexWrap: 'wrap',
                    }}
                  >
                    {usageCapTabs.map((tab) => {
                      const active = usageCapabilityFilter === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setUsageCapabilityFilter(tab.id)}
                          style={{
                            padding: '4px 10px',
                            borderRadius: 'calc(var(--radius-md) - 2px)',
                            border: 'none',
                            cursor: 'pointer',
                            fontSize: '12px',
                            fontWeight: active ? 600 : 500,
                            background: active ? 'var(--color-surface)' : 'transparent',
                            color: active ? 'var(--color-primary)' : 'var(--color-text-secondary)',
                            boxShadow: active ? '0 1px 2px rgba(15, 23, 42, 0.08)' : 'none',
                            transition: 'all 0.15s ease',
                          }}
                        >
                          {tab.label} ({tab.count})
                        </button>
                      );
                    })}
                  </div>
                </div>

                {filteredModels.length > 0 ? (
                  <div
                    style={{
                      overflowX: 'auto',
                      maxWidth: '100%',
                      WebkitOverflowScrolling: 'touch',
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                    }}
                  >
                    <table
                      style={{
                        width: '100%',
                        borderCollapse: 'collapse',
                        fontSize: '12px',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            background: 'var(--color-surface-subtle)',
                            borderBottom: '1px solid var(--color-border)',
                            color: 'var(--color-text-secondary)',
                            textAlign: 'left',
                          }}
                        >
                          <th style={{ padding: '9px 12px', fontWeight: 600, whiteSpace: 'nowrap' }}>模型名称 / 供应商</th>
                          <th style={{ padding: '9px 10px', fontWeight: 600, whiteSpace: 'nowrap' }}>类型</th>
                          <th style={{ padding: '9px 10px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>调用次数</th>
                          <th style={{ padding: '9px 10px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>输入 / 处理量</th>
                          <th style={{ padding: '9px 10px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>输出 / 产出量</th>
                          <th style={{ padding: '9px 10px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>累计总量 (含单位)</th>
                          <th style={{ padding: '9px 10px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>平均耗时</th>
                          <th style={{ padding: '9px 12px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>最近调用</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredModels.map((item) => {
                          const meta = CAPABILITY_META[item.capability] || CAPABILITY_META.llm;
                          const sizeSummary = item.capability === 'image' ? formatImageSizeSummary(item.sizes) : '';
                          const wanHint =
                            item.capability !== 'image' ? formatTokenWanHint(item.total_tokens) : null;
                          return (
                            <tr
                              key={item.key}
                              style={{
                                borderBottom: '1px solid var(--color-border)',
                                background: 'var(--color-surface)',
                              }}
                            >
                              <td style={{ padding: '10px 12px', minWidth: '220px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                  <ProviderIcon providerId={item.provider_id} size={20} />
                                  <div style={{ minWidth: 0 }}>
                                    <div
                                      style={{
                                        fontFamily: 'var(--font-mono, monospace)',
                                        fontWeight: 600,
                                        color: 'var(--color-text)',
                                        wordBreak: 'break-all',
                                      }}
                                    >
                                      {item.model}
                                    </div>
                                    <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                      {item.provider_name || item.provider_id}
                                      {item.protocol ? ` · ${item.protocol}` : ''}
                                    </div>
                                  </div>
                                </div>
                              </td>
                              <td style={{ padding: '10px 10px', whiteSpace: 'nowrap' }}>
                                <span
                                  style={{
                                    display: 'inline-block',
                                    padding: '2px 8px',
                                    borderRadius: '999px',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    background: meta.bg,
                                    color: meta.color,
                                    border: `1px solid ${meta.border}`,
                                  }}
                                >
                                  {meta.label}
                                </span>
                              </td>
                              <td style={{ padding: '10px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                <div style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                                  {item.requests.toLocaleString()} 次
                                </div>
                                {item.capability === 'llm' && item.stream_requests > 0 && (
                                  <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                    流式 {item.stream_requests.toLocaleString()} 次
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: '10px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                {item.capability === 'llm' && (
                                  <span>{item.prompt_tokens.toLocaleString()} Tokens</span>
                                )}
                                {item.capability === 'embedding' && (
                                  <div>
                                    <div>{item.input_texts.toLocaleString()} 段</div>
                                    {item.dimension > 0 && (
                                      <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                        {item.dimension} 维
                                      </div>
                                    )}
                                  </div>
                                )}
                                {item.capability === 'image' && (
                                  <span style={{ color: 'var(--color-text-muted)' }}>按张计费</span>
                                )}
                              </td>
                              <td style={{ padding: '10px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                {item.capability === 'llm' && (
                                  <span>{item.completion_tokens.toLocaleString()} Tokens</span>
                                )}
                                {item.capability === 'embedding' && (
                                  <span style={{ color: 'var(--color-text-muted)' }}>—</span>
                                )}
                                {item.capability === 'image' && (
                                  <div>
                                    <div>{item.images_generated.toLocaleString()} 张</div>
                                    {sizeSummary && (
                                      <div
                                        style={{
                                          fontSize: '11px',
                                          color: 'var(--color-text-muted)',
                                          maxWidth: '180px',
                                          whiteSpace: 'normal',
                                          marginLeft: 'auto',
                                        }}
                                      >
                                        {sizeSummary}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: '10px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                {item.capability === 'image' ? (
                                  <div>
                                    <div style={{ fontWeight: 700, color: meta.color }}>
                                      {item.images_generated.toLocaleString()} 张
                                    </div>
                                    {item.total_tokens > 0 && (
                                      <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                        {item.total_tokens.toLocaleString()} Tokens
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <div>
                                    <div style={{ fontWeight: 700, color: meta.color }}>
                                      {item.total_tokens.toLocaleString()} Tokens
                                    </div>
                                    {wanHint && (
                                      <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                        {wanHint}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: '10px 10px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                                {formatAvgLatency(item.avg_latency_ms, item.capability === 'image' ? '张' : '次')}
                              </td>
                              <td
                                style={{
                                  padding: '10px 12px',
                                  textAlign: 'right',
                                  whiteSpace: 'nowrap',
                                  color: 'var(--color-text-muted)',
                                }}
                              >
                                {formatUsageTime(item.last_used_at, true)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div
                    className="bm-empty"
                    style={{
                      padding: '22px 14px',
                      background: 'var(--color-surface-subtle)',
                      border: '1px dashed var(--color-border-strong)',
                      borderRadius: 'var(--radius-md)',
                      fontSize: '12.5px',
                    }}
                  >
                    {allModels.length === 0
                      ? '暂无模型调用记录。执行招标解读、知识库检索、正文生成、AI 配图或模型测试后将自动分类累计。'
                      : '当前筛选类型下暂无调用记录。'}
                  </div>
                )}
              </div>

              {/* 第三层：可折叠最近调用流水 */}
              {recentCalls.length > 0 && (
                <details
                  style={{
                    borderTop: '1px solid var(--color-border)',
                    paddingTop: '12px',
                  }}
                >
                  <summary
                    style={{
                      fontSize: '12.5px',
                      fontWeight: 600,
                      color: 'var(--color-text-secondary)',
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    最近调用流水（保留最近 {recentCalls.length} 条）
                  </summary>
                  <div
                    style={{
                      marginTop: '10px',
                      maxHeight: '260px',
                      overflowY: 'auto',
                      overflowX: 'auto',
                      maxWidth: '100%',
                      WebkitOverflowScrolling: 'touch',
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                    }}
                  >
                    <table
                      style={{
                        width: '100%',
                        borderCollapse: 'collapse',
                        fontSize: '11.5px',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      <thead>
                        <tr
                          style={{
                            background: 'var(--color-surface-subtle)',
                            borderBottom: '1px solid var(--color-border)',
                            color: 'var(--color-text-secondary)',
                            textAlign: 'left',
                          }}
                        >
                          <th style={{ padding: '7px 10px', fontWeight: 600, whiteSpace: 'nowrap' }}>时间</th>
                          <th style={{ padding: '7px 8px', fontWeight: 600, whiteSpace: 'nowrap' }}>类型</th>
                          <th style={{ padding: '7px 8px', fontWeight: 600, whiteSpace: 'nowrap' }}>供应商 / 模型</th>
                          <th style={{ padding: '7px 8px', fontWeight: 600, whiteSpace: 'nowrap' }}>用量明细 (含单位)</th>
                          <th style={{ padding: '7px 10px', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }}>耗时</th>
                        </tr>
                      </thead>
                      <tbody>
                        {recentCalls.map((call, idx) => {
                          const meta = CAPABILITY_META[call.capability] || CAPABILITY_META.llm;
                          return (
                            <tr
                              key={`${call.timestamp}-${call.model}-${idx}`}
                              style={{
                                borderBottom: '1px solid var(--color-border)',
                                background: 'var(--color-surface)',
                              }}
                            >
                              <td style={{ padding: '7px 10px', whiteSpace: 'nowrap', color: 'var(--color-text-muted)' }}>
                                {formatUsageTime(call.timestamp, true)}
                              </td>
                              <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>
                                <span
                                  style={{
                                    padding: '1px 6px',
                                    borderRadius: '999px',
                                    fontSize: '11px',
                                    fontWeight: 600,
                                    background: meta.bg,
                                    color: meta.color,
                                  }}
                                >
                                  {meta.shortLabel}
                                </span>
                              </td>
                              <td style={{ padding: '7px 8px' }}>
                                <span style={{ color: 'var(--color-text-secondary)' }}>
                                  {call.provider_name || call.provider_id}
                                </span>
                                <span style={{ color: 'var(--color-text-muted)', margin: '0 4px' }}>/</span>
                                <span style={{ fontFamily: 'var(--font-mono, monospace)', color: 'var(--color-text)' }}>
                                  {call.model}
                                </span>
                              </td>
                              <td style={{ padding: '7px 8px', color: 'var(--color-text)' }}>
                                {call.capability === 'llm' && (
                                  <span>
                                    输入 {call.prompt_tokens.toLocaleString()} + 输出{' '}
                                    {call.completion_tokens.toLocaleString()} ={' '}
                                    <strong>{call.total_tokens.toLocaleString()} Tokens</strong>
                                    {call.is_stream && (
                                      <span style={{ marginLeft: '6px', color: 'var(--color-primary)', fontSize: '10.5px' }}>
                                        [流式]
                                      </span>
                                    )}
                                    {call.estimated && (
                                      <span style={{ marginLeft: '6px', color: 'var(--color-text-muted)', fontSize: '10.5px' }}>
                                        [估算]
                                      </span>
                                    )}
                                  </span>
                                )}
                                {call.capability === 'embedding' && (
                                  <span>
                                    向量化 <strong>{call.input_texts.toLocaleString()} 段</strong> ·{' '}
                                    <strong>{call.total_tokens.toLocaleString()} Tokens</strong>
                                    {call.dimension > 0 && (
                                      <span style={{ color: 'var(--color-text-muted)' }}> · {call.dimension} 维</span>
                                    )}
                                    {call.estimated && (
                                      <span style={{ marginLeft: '6px', color: 'var(--color-text-muted)', fontSize: '10.5px' }}>
                                        [估算]
                                      </span>
                                    )}
                                  </span>
                                )}
                                {call.capability === 'image' && (
                                  <span>
                                    生成 <strong>{call.images_generated.toLocaleString()} 张</strong>
                                    {call.image_size && (
                                      <span style={{ color: 'var(--color-text-muted)' }}> · {call.image_size}</span>
                                    )}
                                    {call.total_tokens > 0 && (
                                      <span style={{ color: 'var(--color-text-muted)' }}>
                                        {' '}· {call.total_tokens.toLocaleString()} Tokens
                                      </span>
                                    )}
                                  </span>
                                )}
                              </td>
                              <td
                                style={{
                                  padding: '7px 10px',
                                  textAlign: 'right',
                                  whiteSpace: 'nowrap',
                                  color: 'var(--color-text-muted)',
                                }}
                              >
                                {formatCallDuration(call.latency_ms)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
            </section>
          );
  };

  const renderRbacTab = () => {
    const isAdminSelected = Boolean(
      selectedRole && String(selectedRole.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN,
    );
    const selectedRoleDisplayName = selectedRole
      ? selectedRole.display_name || getRoleDisplayLabel(selectedRole.name)
      : '';
    const selectedRoleDescription = selectedRole
      ? selectedRole.description ||
        (isAdminSelected ? SYSTEM_ROLE_META.admin.description : SYSTEM_ROLE_META.member.description)
      : '';

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
        {rbacLoading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
            <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> 正在加载权限配置...
          </div>
        )}

        {rbacMessage && (
          <div
            className={`bm-callout ${rbacMessage.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
            style={{ alignItems: 'center', justifyContent: 'space-between' }}
          >
            <span>{rbacMessage.text}</span>
            <button
              type="button"
              onClick={() => setRbacMessage(null)}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              style={{ width: '24px', height: '24px' }}
            >
              <X size={14} />
            </button>
          </div>
        )}

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '280px minmax(0, 1fr)',
            gap: isMobile ? '14px' : '18px',
            alignItems: 'start',
          }}
        >
          <div className="bm-card bm-card-pad-sm" style={{ minWidth: 0 }}>
            <div className="bm-card-header" style={{ marginBottom: '10px' }}>
              <h4 className="bm-section-title" style={{ fontSize: '14px' }}>
                <span>系统内置角色</span>
                <span className="bm-tab-count">{rbacRoles.length}</span>
              </h4>
            </div>
            <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '0 0 10px', lineHeight: 1.5 }}>
              系统固定采用「管理员 + 普通成员」双角色模型，简洁清晰。
            </p>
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
                  : { display: 'flex', flexDirection: 'column', gap: '8px' }
              }
            >
              {rbacRoles.map((role) => {
                const isSelected = selectedRoleId === role.id;
                const isRoleAdmin = String(role.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN;
                const roleMemberCount = rbacUsers.filter((u) =>
                  (u.roles || []).some((r) => r.id === role.id),
                ).length;
                const roleLabel = role.display_name || getRoleDisplayLabel(role.name);
                const roleDesc =
                  role.description ||
                  (isRoleAdmin ? SYSTEM_ROLE_META.admin.description : SYSTEM_ROLE_META.member.description);
                return (
                  <div
                    key={role.id}
                    onClick={() => setSelectedRoleId(role.id)}
                    style={{
                      padding: isMobile ? '9px 11px' : '11px 12px',
                      borderRadius: 'var(--radius-md)',
                      cursor: 'pointer',
                      border: `1px solid ${isSelected ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                      borderLeft: isSelected
                        ? '3px solid var(--color-primary)'
                        : '1px solid var(--color-border)',
                      background: isSelected ? '#f8fbff' : 'var(--color-surface)',
                      transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                      ...(isMobile ? { minWidth: '200px', maxWidth: '240px', flexShrink: 0 } : {}),
                    }}
                  >
                    <div
                      style={{
                        fontSize: '13.5px',
                        fontWeight: 600,
                        color: isSelected ? 'var(--color-primary-hover)' : 'var(--color-text)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '6px',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <Shield size={13} color={isSelected ? 'var(--color-primary)' : 'var(--color-text-secondary)'} />
                        <span>{roleLabel}</span>
                      </span>
                      <span className="bm-badge bm-badge-neutral" style={{ height: '19px', fontSize: '11px' }}>
                        {roleMemberCount} 人
                      </span>
                    </div>
                    <div
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        marginTop: '4px',
                        lineHeight: 1.45,
                      }}
                    >
                      {roleDesc}
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '5px' }}>
                      {isRoleAdmin ? '拥有全部系统权限' : `已开启 ${(role.permissions || []).length} 项权限`}
                    </div>
                  </div>
                );
              })}
              {rbacRoles.length === 0 && (
                <div className="bm-empty" style={{ padding: '24px 12px', width: '100%' }}>
                  <div style={{ fontSize: '13px', marginBottom: '10px' }}>暂无角色</div>
                  <button
                    type="button"
                    onClick={handleInitRbac}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    初始化默认角色
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
            {selectedRole ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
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
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--color-text)' }}>
                        {selectedRoleDisplayName}
                      </h3>
                      <span className={`bm-badge ${isAdminSelected ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                        系统内置角色
                      </span>
                    </div>
                    <p style={{ margin: '6px 0 0', fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.55 }}>
                      {selectedRoleDescription}
                    </p>
                  </div>
                  <span className="bm-badge bm-badge-neutral" style={{ flexShrink: 0 }}>
                    {isAdminSelected
                      ? `全部 ${rbacPermissions.length} 项权限`
                      : `已勾选 ${(selectedRole.permissions || []).length} / ${rbacPermissions.length} 项`}
                  </span>
                </div>

                {isAdminSelected ? (
                  <div className="bm-callout bm-callout-info" style={{ alignItems: 'center' }}>
                    <Shield size={15} style={{ flexShrink: 0 }} />
                    <span>
                      管理员默认拥有全站所有权限（含全部项目、知识库维护、资讯管理与成员配置），权限保持全开以防误锁；如需按需调整普通成员的功能边界，请切换左侧「普通成员」。
                    </span>
                  </div>
                ) : (
                  <div className="bm-callout bm-callout-info" style={{ alignItems: 'center' }}>
                    <Shield size={15} style={{ flexShrink: 0 }} />
                    <span>
                      勾选或取消下方权限将立即生效。默认仅开放个人项目编标、检索引用知识库及浏览采集共享资讯，确保公共资料与团队数据安全。
                    </span>
                  </div>
                )}

                <div>
                  <h4 className="bm-section-title" style={{ fontSize: '14px', marginBottom: '10px' }}>
                    权限范围配置
                  </h4>
                  <div
                    style={{
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                      overflow: 'hidden',
                    }}
                  >
                    {Object.entries(permissionsByCategory)
                      .sort(([catA], [catB]) => getPermissionCategoryMeta(catA).order - getPermissionCategoryMeta(catB).order)
                      .map(([category, perms]) => {
                        const catMeta = getPermissionCategoryMeta(category);
                        const isAdminCategory = category.toLowerCase() === 'admin';
                        const assignedCount = isAdminSelected
                          ? perms.length
                          : perms.filter((p) => selectedRolePermissionIds.has(p.id)).length;
                        const allSelected = perms.length > 0 && assignedCount === perms.length;
                        return (
                          <div key={category}>
                            <div
                              onClick={() => toggleCategory(category)}
                              style={{
                                padding: '10px 12px',
                                background: isAdminCategory ? '#f0f7ff' : 'var(--color-surface-subtle)',
                                borderBottom: '1px solid var(--color-border)',
                                cursor: 'pointer',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                flexWrap: isMobile ? 'wrap' : undefined,
                                gap: '10px',
                                fontSize: '13px',
                                fontWeight: 600,
                                color: 'var(--color-text)',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                                {expandedCategories.has(category) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                    <span>{catMeta.label}</span>
                                    {isAdminCategory && (
                                      <span className="bm-badge bm-badge-primary" style={{ height: '18px', fontSize: '10.5px' }}>
                                        管理中心
                                      </span>
                                    )}
                                  </div>
                                  {catMeta.description && (
                                    <div style={{ fontSize: '11.5px', fontWeight: 400, color: 'var(--color-text-secondary)', marginTop: '1px' }}>
                                      {catMeta.description}
                                    </div>
                                  )}
                                </div>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                                {!isAdminSelected && (
                                  <button
                                    type="button"
                                    disabled={permMutationBusy}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleToggleCategoryPermissions(selectedRole.id, perms, allSelected);
                                    }}
                                    className="bm-btn bm-btn-ghost bm-btn-sm"
                                    style={{ height: '24px', padding: '0 8px', fontSize: '11.5px', color: 'var(--color-primary)' }}
                                  >
                                    {allSelected ? '取消全选' : '全选本组'}
                                  </button>
                                )}
                                <span className={`bm-badge ${assignedCount > 0 ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                                  {assignedCount}/{perms.length}
                                </span>
                              </div>
                            </div>
                            {expandedCategories.has(category) && (
                              <div
                                style={{
                                  padding: isMobile ? '10px 12px' : '10px 14px 12px 26px',
                                  borderBottom: '1px solid var(--color-border)',
                                  background: 'var(--color-surface)',
                                  display: 'grid',
                                  gridTemplateColumns: isMobile
                                    ? 'minmax(0, 1fr)'
                                    : 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                                  gap: '8px 16px',
                                }}
                              >
                                {perms.map((perm) => {
                                  const checked = isAdminSelected || selectedRolePermissionIds.has(perm.id);
                                  const adminMeta = ADMIN_PERMISSION_META[perm.code as AdminPermissionCode];
                                  const descText = perm.description || adminMeta?.description || '';
                                  return (
                                    <label
                                      key={perm.id}
                                      title={perm.code}
                                      style={{
                                        display: 'flex',
                                        alignItems: 'flex-start',
                                        gap: '8px',
                                        padding: '8px 10px',
                                        borderRadius: '7px',
                                        border: `1px solid ${checked ? 'var(--color-primary-border)' : 'var(--color-border)'}`,
                                        background: checked ? '#f8fbff' : 'var(--color-surface)',
                                        cursor: isAdminSelected ? 'default' : 'pointer',
                                        opacity: isAdminSelected ? 0.85 : 1,
                                        fontSize: '13px',
                                        color: 'var(--color-text-body)',
                                      }}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled={isAdminSelected || permMutationBusy}
                                        onChange={() => {
                                          if (!isAdminSelected && !permMutationBusy) {
                                            void handleTogglePermission(
                                              selectedRole.id,
                                              perm.id,
                                              checked,
                                            );
                                          }
                                        }}
                                        style={{
                                          width: '15px',
                                          height: '15px',
                                          cursor: isAdminSelected || permMutationBusy ? 'not-allowed' : 'pointer',
                                          marginTop: '2px',
                                          flexShrink: 0,
                                        }}
                                      />
                                      <div style={{ minWidth: 0, flex: 1 }}>
                                        <div style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                                          {perm.name}
                                        </div>
                                        {descText && (
                                          <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', marginTop: '2px', lineHeight: 1.45 }}>
                                            {descText}
                                          </div>
                                        )}
                                      </div>
                                    </label>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    {Object.keys(permissionsByCategory).length === 0 && (
                      <div className="bm-empty" style={{ padding: '20px', fontSize: '13px' }}>
                        暂无权限数据
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      flexWrap: 'wrap',
                      marginBottom: '10px',
                    }}
                  >
                    <h4 className="bm-section-title" style={{ fontSize: '14px' }}>
                      <Users size={14} color="var(--color-primary)" />
                      <span>当前属于「{selectedRoleDisplayName}」的成员</span>
                      <span className="bm-tab-count">{selectedRoleUsers.length}</span>
                    </h4>
                    <button
                      type="button"
                      onClick={() => handleSelectTab('users')}
                      className="bm-btn bm-btn-ghost bm-btn-sm"
                      style={{ color: 'var(--color-primary)' }}
                    >
                      <span>前往用户管理调整角色</span>
                      <ArrowRight size={12} />
                    </button>
                  </div>
                  {selectedRoleUsers.length > 0 ? (
                    <div className="bm-table-wrap">
                      <table className="bm-table">
                        <thead>
                          <tr>
                            <th>姓名</th>
                            <th>邮箱</th>
                            <th style={{ textAlign: 'right', width: '100px' }}>状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {selectedRoleUsers.map((user) => (
                            <tr key={user.id}>
                              <td style={{ fontWeight: 500, color: 'var(--color-text)' }}>{user.name}</td>
                              <td style={{ color: 'var(--color-text-secondary)' }}>{user.email}</td>
                              <td style={{ textAlign: 'right' }}>
                                <span className={`bm-badge ${user.is_active !== false ? 'bm-badge-success' : 'bm-badge-danger'}`}>
                                  {user.is_active !== false ? '启用' : '已停用'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div
                      className="bm-empty"
                      style={{
                        padding: '18px',
                        borderRadius: 'var(--radius-md)',
                        background: 'var(--color-surface-subtle)',
                        border: '1px dashed var(--color-border-strong)',
                        fontSize: '13px',
                      }}
                    >
                      暂无该角色成员，可在「用户管理」中新建成员或编辑成员切换角色
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="bm-empty" style={{ padding: '56px 20px' }}>
                <Shield size={36} color="var(--color-border-strong)" style={{ marginBottom: '10px' }} />
                <div style={{ fontSize: '14px', fontWeight: 500 }}>请从左侧选择一个角色查看详情</div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderRoleSelector = (
    selectedIds: string[],
    onSelect: (roleId: string) => void,
    radioGroupName: string,
    options?: { disableDemoteSelf?: boolean },
  ) => {
    const selectedRoleIdVal = selectedIds[0] || '';
    const lockSelfAdmin = Boolean(options?.disableDemoteSelf);
    return (
      <div>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '6px',
            gap: '8px',
          }}
        >
          <label className="bm-label" style={{ marginBottom: 0 }}>
            账号角色
          </label>
          <span className="bm-section-meta">
            {lockSelfAdmin ? '当前登录管理员不可降级为普通成员' : '二选一，默认分配普通成员'}
          </span>
        </div>
        {userDialogRoles.length > 0 ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr',
              gap: '8px',
            }}
          >
            {userDialogRoles.map((role) => {
              const checked = selectedRoleIdVal === role.id;
              const isRoleAdmin = String(role.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN;
              const isDisabledOption = lockSelfAdmin && !isRoleAdmin;
              const roleLabel = role.display_name || getRoleDisplayLabel(role.name);
              const shortDesc = isRoleAdmin
                ? '可查看与修改全团队项目，维护知识库、资讯中心与平台配置'
                : '独立编标个人项目，共享查看采集资讯，只读引用知识库';
              return (
                <label
                  key={role.id}
                  title={isDisabledOption ? '不能将当前登录的管理员账号降级为普通成员' : undefined}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '9px',
                    padding: '10px 11px',
                    borderRadius: 'var(--radius-md)',
                    border: `1.5px solid ${checked ? 'var(--color-primary)' : 'var(--color-border)'}`,
                    background: checked ? '#f8fbff' : 'var(--color-surface)',
                    cursor: isDisabledOption ? 'not-allowed' : 'pointer',
                    opacity: isDisabledOption ? 0.55 : 1,
                    transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                  }}
                >
                  <input
                    type="radio"
                    name={radioGroupName}
                    checked={checked}
                    disabled={isDisabledOption}
                    onChange={() => {
                      if (!isDisabledOption) {
                        onSelect(role.id);
                      }
                    }}
                    style={{
                      width: '15px',
                      height: '15px',
                      marginTop: '2px',
                      cursor: isDisabledOption ? 'not-allowed' : 'pointer',
                      flexShrink: 0,
                      accentColor: 'var(--color-primary)',
                    }}
                  />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        fontSize: '13px',
                        fontWeight: 600,
                        color: checked ? 'var(--color-primary-hover)' : 'var(--color-text)',
                        lineHeight: 1.35,
                      }}
                    >
                      <span>{roleLabel}</span>
                      {!isRoleAdmin && (
                        <span className="bm-badge bm-badge-neutral" style={{ height: '17px', fontSize: '10px', padding: '0 5px' }}>
                          推荐默认
                        </span>
                      )}
                    </span>
                    <span
                      style={{
                        display: 'block',
                        fontSize: '11.5px',
                        color: 'var(--color-text-secondary)',
                        marginTop: '3px',
                        lineHeight: 1.45,
                      }}
                    >
                      {shortDesc}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        ) : (
          <div
            style={{
              padding: '12px',
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--color-border-strong)',
              background: 'var(--color-surface-subtle)',
              fontSize: '12px',
              color: 'var(--color-text-secondary)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            }}
          >
            <span>暂无可选角色</span>
            <button
              type="button"
              onClick={() => {
                resetCreateUserDialog();
                closeEditUserDialog();
                handleSelectTab('rbac');
              }}
              className="bm-btn bm-btn-ghost bm-btn-sm"
              style={{ color: 'var(--color-primary)', padding: '0 6px' }}
            >
              前往权限管理
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderUsersTab = () => {
    const keyword = userSearch.trim().toLowerCase();
    const filteredUsers = keyword
      ? rbacUsers.filter((user) => {
          const nameHit = (user.name || '').toLowerCase().includes(keyword);
          const emailHit = (user.email || '').toLowerCase().includes(keyword);
          const roleHit = (user.roles || []).some(
            (r) =>
              (r.display_name || '').toLowerCase().includes(keyword) ||
              (r.name || '').toLowerCase().includes(keyword),
          );
          return nameHit || emailHit || roleHit;
        })
      : rbacUsers;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
        {rbacLoading && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--color-text-secondary)' }}>
            <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> 正在加载用户与角色数据...
          </div>
        )}

        {rbacMessage && (
          <div
            className={`bm-callout ${rbacMessage.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
            style={{ alignItems: 'center', justifyContent: 'space-between' }}
          >
            <span>{rbacMessage.text}</span>
            <button
              type="button"
              onClick={() => setRbacMessage(null)}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              style={{ width: '24px', height: '24px' }}
            >
              <X size={14} />
            </button>
          </div>
        )}

        <section className="bm-card bm-card-pad">
          <div className="bm-card-header">
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
              <h3 className="bm-section-title">
                <Users size={16} color="var(--color-primary)" />
                <span>用户管理</span>
                <span className="bm-tab-count">{rbacUsers.length}</span>
              </h3>
              <p className="bm-section-meta" style={{ marginTop: '3px' }}>
                管理团队成员账号及所属权限角色，角色权限范围可在「权限管理」中维护
              </p>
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
              {rbacUsers.length > 0 && (
                <div className="bm-search-box" style={{ width: isMobile ? '100%' : '220px', maxWidth: '100%', position: 'relative' }}>
                  <span className="bm-search-icon">
                    <Search size={13} />
                  </span>
                  <input
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="按姓名、邮箱或角色筛选..."
                    className="bm-input bm-input-sm"
                    style={{ paddingRight: userSearch ? '28px' : undefined }}
                  />
                  {userSearch && (
                    <button
                      type="button"
                      onClick={() => setUserSearch('')}
                      aria-label="清空用户搜索"
                      title="清空搜索"
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{
                        position: 'absolute',
                        right: '3px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        width: '22px',
                        height: '22px',
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              )}
              <button
                type="button"
                onClick={() => {
                  setNewUserName('');
                  setNewUserEmail('');
                  setNewUserPassword('');
                  setShowNewUserPassword(false);
                  setUserDialogError('');
                  setNewUserRoleIds(resolveDefaultMemberRoleIds());
                  setShowCreateUserDialog(true);
                }}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <UserPlus size={13} />
                <span>新建用户</span>
              </button>
            </div>
          </div>

          {rbacUsers.length === 0 ? (
            <div className="bm-empty" style={{ padding: '40px 20px', fontSize: '13px' }}>
              暂无用户数据
            </div>
          ) : filteredUsers.length === 0 ? (
            <div className="bm-empty" style={{ padding: '32px 20px', fontSize: '13px' }}>
              未找到匹配「{userSearch}」的用户
            </div>
          ) : (
            <div className="bm-table-wrap">
              <table className="bm-table">
                <thead>
                  <tr>
                    <th>姓名</th>
                    <th>邮箱 / 账号标识</th>
                    <th>登录方式</th>
                    <th>状态</th>
                    <th>角色</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredUsers.map((user) => {
                    const isActive = user.is_active !== false;
                    const isSelf = currentUser?.id === user.id;
                    const hasFeishu = (user.auth_providers || []).includes('feishu');
                    const isPlaceholderEmail = (user.email || '').endsWith('@feishu.local');
                    const isBusy = userActionBusyId === user.id;
                    return (
                      <tr key={user.id} style={{ opacity: isActive ? 1 : 0.65 }}>
                        <td style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <span>{user.name}</span>
                            {isSelf && (
                              <span className="bm-badge bm-badge-neutral" style={{ fontSize: '10.5px' }}>
                                当前账号
                              </span>
                            )}
                          </div>
                        </td>
                        <td style={{ color: 'var(--color-text-secondary)' }}>
                          {isPlaceholderEmail ? (
                            <span title={user.email}>飞书账号（未同步邮箱）</span>
                          ) : (
                            user.email
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                            {hasFeishu && (
                              <span
                                className="bm-badge"
                                style={{
                                  background: '#eff6ff',
                                  color: '#1d4ed8',
                                  border: '1px solid #bfdbfe',
                                }}
                                title={user.feishu_tenant_key ? `企业标识: ${user.feishu_tenant_key}` : '飞书 OAuth2 登录'}
                              >
                                飞书
                              </span>
                            )}
                            {user.has_password && (
                              <span className="bm-badge bm-badge-neutral">本地密码</span>
                            )}
                            {!hasFeishu && !user.has_password && (
                              <span className="bm-badge bm-badge-neutral">未设凭证</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <span className={`bm-badge ${isActive ? 'bm-badge-success' : 'bm-badge-danger'}`}>
                            {isActive ? '启用' : '已停用'}
                          </span>
                        </td>
                        <td>
                          {(() => {
                            const roles = user.roles || [];
                            const isUserAdmin =
                              roles.some((r) => String(r.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN) ||
                              String(user.role || '').toLowerCase() === SYSTEM_ROLES.ADMIN;
                            return (
                              <span className={`bm-badge ${isUserAdmin ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                                {isUserAdmin ? '管理员' : '普通成员'}
                              </span>
                            );
                          })()}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: '6px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setEditingUserId(user.id);
                                setEditUserName(user.name);
                                setEditUserEmail(user.email);
                                setEditUserPassword('');
                                setShowEditUserPassword(false);
                                setConfirmUnbindFeishuId('');
                                setUserDialogError('');
                                setEditUserRoleIds(resolveSingleRoleIdsForUser(user));
                              }}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              disabled={isBusy || isSelf}
                              onClick={() => void handleToggleUserActive(user)}
                              className={`bm-btn bm-btn-sm ${isActive ? 'bm-btn-secondary' : 'bm-btn-primary'}`}
                              title={isSelf ? '不能停用当前登录账号' : isActive ? '停用该账号' : '恢复该账号登录权限'}
                            >
                              {isActive ? '停用' : '启用'}
                            </button>
                            {deleteConfirmId === user.id ? (
                              <>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => handleDeleteUser(user.id)}
                                  className="bm-btn bm-btn-danger bm-btn-sm"
                                >
                                  确认
                                </button>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => setDeleteConfirmId('')}
                                  className="bm-btn bm-btn-secondary bm-btn-sm"
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy || isSelf}
                                onClick={() => setDeleteConfirmId(user.id)}
                                className="bm-btn bm-btn-danger bm-btn-sm"
                                title={isSelf ? '不能删除当前登录账号' : undefined}
                              >
                                删除
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {showCreateUserDialog && (
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget && !userSaving) resetCreateUserDialog();
            }}
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(15, 23, 42, 0.42)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '12px',
              zIndex: 1000,
            }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!userSaving) void handleCreateUser();
              }}
              className="bm-card bm-card-pad"
              style={{
                width: 'min(460px, calc(100vw - 24px))',
                maxWidth: 'calc(100vw - 24px)',
                maxHeight: '90dvh',
                overflowY: 'auto',
                boxShadow: 'var(--shadow-popover)',
              }}
            >
              <div className="bm-card-header" style={{ marginBottom: '16px' }}>
                <h3 className="bm-section-title">新建用户</h3>
                <button
                  type="button"
                  onClick={resetCreateUserDialog}
                  disabled={userSaving}
                  aria-label="关闭新建用户弹窗"
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                >
                  <X size={15} />
                </button>
              </div>
              {userDialogError && (
                <div className="bm-callout bm-callout-danger" style={{ marginBottom: '14px', fontSize: '12.5px', padding: '9px 12px' }}>
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>{userDialogError}</span>
                </div>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '18px' }}>
                <div>
                  <label className="bm-label">姓名</label>
                  <input
                    type="text"
                    value={newUserName}
                    onChange={(e) => {
                      setNewUserName(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    placeholder="请输入成员姓名"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">邮箱</label>
                  <input
                    type="email"
                    value={newUserEmail}
                    onChange={(e) => {
                      setNewUserEmail(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    placeholder="user@company.com"
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">密码（至少 8 位）</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showNewUserPassword ? 'text' : 'password'}
                      value={newUserPassword}
                      onChange={(e) => {
                        setNewUserPassword(e.target.value);
                        if (userDialogError) setUserDialogError('');
                      }}
                      placeholder="请设置不少于 8 位的登录密码"
                      className="bm-input"
                      style={{ paddingRight: '36px' }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewUserPassword((prev) => !prev)}
                      aria-label={showNewUserPassword ? '隐藏密码' : '显示密码'}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{
                        position: 'absolute',
                        right: '4px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        width: '28px',
                        height: '28px',
                      }}
                    >
                      {showNewUserPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
                {renderRoleSelector(
                  newUserRoleIds,
                  (roleId) => setNewUserRoleIds([roleId]),
                  'create-user-role',
                )}
              </div>
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={resetCreateUserDialog}
                  disabled={userSaving}
                  className="bm-btn bm-btn-secondary"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={userSaving || !newUserName.trim() || !newUserEmail.trim() || !newUserPassword}
                  className="bm-btn bm-btn-primary"
                >
                  {userSaving ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : null}
                  <span>{userSaving ? '创建中...' : '创建用户'}</span>
                </button>
              </div>
            </form>
          </div>
        )}

        {editingUserId && (
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget && !userSaving) closeEditUserDialog();
            }}
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(15, 23, 42, 0.42)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '12px',
              zIndex: 1000,
            }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!userSaving) void handleUpdateUser();
              }}
              className="bm-card bm-card-pad"
              style={{
                width: 'min(460px, calc(100vw - 24px))',
                maxWidth: 'calc(100vw - 24px)',
                maxHeight: '90dvh',
                overflowY: 'auto',
                boxShadow: 'var(--shadow-popover)',
              }}
            >
              <div className="bm-card-header" style={{ marginBottom: '16px' }}>
                <h3 className="bm-section-title">编辑用户</h3>
                <button
                  type="button"
                  onClick={closeEditUserDialog}
                  disabled={userSaving}
                  aria-label="关闭编辑用户弹窗"
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                >
                  <X size={15} />
                </button>
              </div>
              {userDialogError && (
                <div className="bm-callout bm-callout-danger" style={{ marginBottom: '14px', fontSize: '12.5px', padding: '9px 12px' }}>
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>{userDialogError}</span>
                </div>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '18px' }}>
                <div>
                  <label className="bm-label">姓名</label>
                  <input
                    type="text"
                    value={editUserName}
                    onChange={(e) => {
                      setEditUserName(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">邮箱</label>
                  <input
                    type="email"
                    value={editUserEmail}
                    onChange={(e) => {
                      setEditUserEmail(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    className="bm-input"
                  />
                </div>
                <div>
                  <label className="bm-label">重置本地密码（可选，至少 8 位）</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showEditUserPassword ? 'text' : 'password'}
                      value={editUserPassword}
                      onChange={(e) => {
                        setEditUserPassword(e.target.value);
                        if (userDialogError) setUserDialogError('');
                      }}
                      placeholder="留空则保持原有密码不变"
                      className="bm-input"
                      style={{ paddingRight: '36px' }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowEditUserPassword((prev) => !prev)}
                      aria-label={showEditUserPassword ? '隐藏密码' : '显示密码'}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{
                        position: 'absolute',
                        right: '4px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        width: '28px',
                        height: '28px',
                      }}
                    >
                      {showEditUserPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
                {(() => {
                  const target = rbacUsers.find((u) => u.id === editingUserId);
                  const hasFeishu = Boolean(target?.auth_providers?.includes('feishu'));
                  if (!target || !hasFeishu) return null;
                  const confirmingUnbind = confirmUnbindFeishuId === target.id;
                  return (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: confirmingUnbind ? '#fffbeb' : '#f8fafc',
                        border: `1px solid ${confirmingUnbind ? 'var(--color-warning-border)' : 'var(--color-border)'}`,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '10px',
                        }}
                      >
                        <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', flex: '1 1 240px', minWidth: 0 }}>
                          已绑定飞书身份{target.feishu_tenant_key ? `（企业 ${target.feishu_tenant_key}）` : ''}
                        </div>
                        {!confirmingUnbind ? (
                          <button
                            type="button"
                            disabled={userActionBusyId === target.id}
                            onClick={() => setConfirmUnbindFeishuId(target.id)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                          >
                            解绑飞书
                          </button>
                        ) : (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                            <button
                              type="button"
                              disabled={userActionBusyId === target.id}
                              onClick={() => void handleUnbindFeishu(target)}
                              className="bm-btn bm-btn-danger bm-btn-sm"
                            >
                              {userActionBusyId === target.id ? '解绑中...' : '确认解绑'}
                            </button>
                            <button
                              type="button"
                              disabled={userActionBusyId === target.id}
                              onClick={() => setConfirmUnbindFeishuId('')}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              取消
                            </button>
                          </div>
                        )}
                      </div>
                      {confirmingUnbind && (
                        <div style={{ fontSize: '11.5px', color: 'var(--color-warning-hover)', lineHeight: 1.45 }}>
                          解绑后将立即吊销该用户的飞书登录会话，确定继续吗？
                        </div>
                      )}
                    </div>
                  );
                })()}
                {renderRoleSelector(
                  editUserRoleIds,
                  (roleId) => setEditUserRoleIds([roleId]),
                  'edit-user-role',
                  {
                    disableDemoteSelf: Boolean(
                      currentUser?.id &&
                        editingUserId === currentUser.id &&
                        adminRoleObj &&
                        editUserRoleIds.includes(adminRoleObj.id),
                    ),
                  },
                )}
              </div>
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={closeEditUserDialog}
                  disabled={userSaving}
                  className="bm-btn bm-btn-secondary"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={userSaving || !editUserName.trim() || !editUserEmail.trim()}
                  className="bm-btn bm-btn-primary"
                >
                  {userSaving ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : null}
                  <span>{userSaving ? '保存中...' : '保存修改'}</span>
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    );
  };

  const handleCopyBrowserUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedBrowserUrl(url);
      window.setTimeout(() => {
        setCopiedBrowserUrl((prev) => (prev === url ? null : prev));
      }, 1800);
    } catch {
      // 忽略剪贴板权限异常
    }
  };

  const handleOpenBrowserUrl = (url: string) => {
    if (window.electronAPI?.openExternal) {
      void window.electronAPI.openExternal(url).catch(() => undefined);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const renderConnectionTab = () => {
    const isLocalStarting = connActiveMode === 'local' && connBackendStatus?.state === 'starting';
    const localBackendError =
      connActiveMode === 'local' && connBackendStatus?.state === 'error' ? connBackendStatus.error : null;
    const effectiveDbLabel = formatDbType(connHealth?.db_type || dbType);
    const normalizedRemotePreview =
      connDraftMode === 'remote' && connDraftRemoteUrl.trim() ? normalizeApiBase(connDraftRemoteUrl) : '';
    const activeListenPort =
      connBackendStatus?.mode === 'local' && connBackendStatus.port
        ? connBackendStatus.port
        : connActivePort || inferLocalPortFromBase(connActiveApiBase);
    const portFallbackReason = connActiveMode === 'local' ? connBackendStatus?.portFallbackReason || null : null;
    const effectiveLanAddresses =
      Array.isArray(connBackendStatus?.lanAddresses) && connBackendStatus.lanAddresses.length > 0
        ? connBackendStatus.lanAddresses
        : connLanAddresses;
    const localBrowserUrl = `http://127.0.0.1:${activeListenPort}`;
    const lanBrowserUrls = connActiveAllowLan
      ? effectiveLanAddresses.map((ip) => `http://${ip}:${activeListenPort}`)
      : [];
    const isExternalLocalBackend = connActiveMode === 'local' && connBackendStatus?.source === 'external';

    const statusBadge = (() => {
      if (isLocalStarting) {
        return { cls: 'bm-badge bm-badge-warning', text: '本地服务启动中...' };
      }
      if (connHealthChecking && !connHealth) {
        return { cls: 'bm-badge bm-badge-neutral', text: '检测连接中...' };
      }
      if (connHealth) {
        if (connHealth.db_ready) {
          return { cls: 'bm-badge bm-badge-success', text: `已连接 · ${effectiveDbLabel}` };
        }
        return { cls: 'bm-badge bm-badge-warning', text: `数据库未就绪 · ${effectiveDbLabel}` };
      }
      return { cls: 'bm-badge bm-badge-danger', text: '未连接' };
    })();

    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: isMobile
            ? 'minmax(0, 1fr)'
            : 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))',
          gap: '18px',
          alignItems: 'start',
        }}
      >
        <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
          <div style={{ marginBottom: '16px' }}>
            <h3 className="bm-section-title">
              <Server size={15} color="var(--color-primary)" />
              <span>服务连接模式切换</span>
            </h3>
            <p className="bm-section-meta" style={{ marginTop: '4px' }}>
              单人使用选本地模式，多人协作可切至远程服务端
            </p>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1fr 1fr',
              gap: '10px',
              marginBottom: '16px',
            }}
          >
            <button
              type="button"
              onClick={() => {
                setConnDraftMode('local');
                setConnTestResult(null);
                setConnFeedback(null);
              }}
              style={{
                textAlign: 'left',
                padding: '12px 14px',
                borderRadius: '10px',
                border:
                  connDraftMode === 'local'
                    ? '1.5px solid var(--color-primary)'
                    : '1px solid var(--color-border)',
                background: connDraftMode === 'local' ? '#f8fbff' : 'var(--color-surface)',
                cursor: 'pointer',
                transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '6px',
                  fontSize: '13px',
                  fontWeight: 600,
                  color: 'var(--color-text)',
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Laptop
                    size={15}
                    color={connDraftMode === 'local' ? 'var(--color-primary)' : 'var(--color-text-secondary)'}
                  />
                  本地单机模式
                </span>
                {connDraftMode === 'local' && <span className="bm-badge bm-badge-primary">已选</span>}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '5px' }}>
                数据存在本电脑 · 打开即用无需登录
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
                padding: '12px 14px',
                borderRadius: '10px',
                border:
                  connDraftMode === 'remote'
                    ? '1.5px solid var(--color-primary)'
                    : '1px solid var(--color-border)',
                background: connDraftMode === 'remote' ? '#f8fbff' : 'var(--color-surface)',
                cursor: 'pointer',
                transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '6px',
                  fontSize: '13px',
                  fontWeight: 600,
                  color: 'var(--color-text)',
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Server
                    size={15}
                    color={connDraftMode === 'remote' ? 'var(--color-primary)' : 'var(--color-text-secondary)'}
                  />
                  远程团队服务器
                </span>
                {connDraftMode === 'remote' && <span className="bm-badge bm-badge-primary">已选</span>}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '5px' }}>
                共享项目数据 · 账号登录与角色权限
              </div>
            </button>
          </div>

          {connDraftMode === 'local' ? (
            <details
              open={Boolean((connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0') || connDraftAllowLan)}
              style={{
                marginBottom: '16px',
                border: '1px solid var(--color-border)',
                borderRadius: '10px',
                background: 'var(--color-surface-subtle)',
                padding: '10px 14px',
              }}
            >
              <summary
                style={{
                  cursor: 'pointer',
                  userSelect: 'none',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                <SlidersHorizontal size={13} color="var(--color-primary)" />
                <span>高级网络设置（自定义端口与局域网共享）</span>
                <span className="bm-badge bm-badge-neutral" style={{ height: '19px', fontSize: '11px', fontVariantNumeric: 'tabular-nums' }}>
                  端口 {connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0' ? connDraftLocalPort.trim() : activeListenPort} · {connDraftAllowLan ? '允许局域网同事访问' : '仅本电脑使用'}
                </span>
              </summary>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' }}>
                <div>
                  <label className="bm-label">本地服务端口（可选）</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <input
                      type="number"
                      min={0}
                      max={65535}
                      value={connDraftLocalPort}
                      onChange={(e) => setConnDraftLocalPort(e.target.value)}
                      placeholder="自动随机"
                      className="bm-input"
                      style={{ width: '132px' }}
                    />
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                      {connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0'
                        ? `将使用固定端口 ${connDraftLocalPort.trim()}（修改后点击下方「保存并生效」重启）`
                        : `默认自动分配空闲端口（当前运行端口：${activeListenPort}）`}
                    </span>
                  </div>
                </div>

                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: '10px',
                    border: connDraftAllowLan
                      ? '1px solid var(--color-primary-border)'
                      : '1px solid var(--color-border)',
                    background: connDraftAllowLan ? '#f8fbff' : 'var(--color-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '12px',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '13px',
                          fontWeight: 600,
                          color: 'var(--color-text)',
                        }}
                      >
                        <Globe size={14} color={connDraftAllowLan ? 'var(--color-primary)' : 'var(--color-text-secondary)'} />
                        <span>允许同一局域网同事在浏览器访问</span>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                        {connDraftAllowLan
                          ? `保存后同局域网同事可通过浏览器打开右侧局域网网址（端口 ${connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0' ? connDraftLocalPort.trim() : activeListenPort}）`
                          : '仅本电脑使用，局域网内其他设备无法访问'}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={connDraftAllowLan}
                      aria-label="允许同一局域网同事在浏览器访问"
                      onClick={() => {
                        setConnDraftAllowLan((prev) => !prev);
                        setConnFeedback(null);
                      }}
                      className={`bm-switch${connDraftAllowLan ? ' is-checked' : ''}`}
                    >
                      <span className="bm-switch-thumb" />
                    </button>
                  </div>

                  {connDraftAllowLan && (
                    <div
                      className="bm-callout bm-callout-warning"
                      style={{ fontSize: '12px', padding: '8px 10px', margin: 0 }}
                    >
                      <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                      <span>
                        单机模式默认免登录，开启后同一局域网内的其他设备可直接访问本电脑上的标书数据；请仅在可信办公网络开启，并确认系统防火墙已放行对应端口（如需固定访问网址，可在上方填写固定端口号）。
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </details>
          ) : (
            <div style={{ marginBottom: '16px' }}>
              <label className="bm-label">远程服务器地址</label>
              <input
                type="text"
                value={connDraftRemoteUrl}
                onChange={(e) => setConnDraftRemoteUrl(e.target.value)}
                placeholder="http://192.168.1.100:8000"
                className="bm-input"
              />
              <div style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '5px', wordBreak: 'break-all' }}>
                {normalizedRemotePreview
                  ? `连接地址预览：${normalizedRemotePreview}`
                  : '可输入 http://IP:端口 或团队域名，保存时系统自动补全接口路径'}
              </div>
            </div>
          )}

          {connTestResult && (
            <div
              className={`bm-callout ${
                connTestResult.ok
                  ? 'bm-callout-success'
                  : connTestResult.degraded
                  ? 'bm-callout-warning'
                  : 'bm-callout-danger'
              }`}
              style={{ marginBottom: '14px', fontSize: '12px', padding: '9px 12px' }}
            >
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
            <div
              className={`bm-callout ${connFeedback.type === 'success' ? 'bm-callout-info' : 'bm-callout-danger'}`}
              style={{ marginBottom: '14px', fontSize: '12px', padding: '9px 12px' }}
            >
              <span>{connFeedback.text}</span>
            </div>
          )}

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={handleTestServerConnection}
              disabled={connTesting || connSaving}
              className="bm-btn bm-btn-secondary"
              style={{ flex: 1 }}
            >
              {connTesting ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : null}
              <span>{connTesting ? '测试中...' : '测试连接'}</span>
            </button>
            <button
              type="button"
              onClick={handleSaveServerConnection}
              disabled={connSaving || connTesting}
              className="bm-btn bm-btn-primary"
              style={{ flex: 1 }}
            >
              {connSaving ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={14} />}
              <span>{connSaving ? '切换中...' : '保存并生效'}</span>
            </button>
          </div>
        </section>

        <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
          <div className="bm-card-header">
            <h3 className="bm-section-title">当前连接状态</h3>
            <button
              type="button"
              onClick={() => {
                void loadConnectionState();
              }}
              disabled={connHealthChecking}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RefreshCw size={12} style={connHealthChecking ? { animation: 'spin 1s linear infinite' } : undefined} />
              <span>刷新状态</span>
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '13px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                padding: '10px 12px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
              }}
            >
              <span style={{ color: 'var(--color-text-secondary)' }}>当前运行模式</span>
              {(() => {
                const isRemoteActive = connActiveMode === 'remote' || !isLocalApiBase(connActiveApiBase);
                return (
                  <span className={`bm-badge ${isRemoteActive ? 'bm-badge-primary' : 'bm-badge-success'}`}>
                    {isRemoteActive ? <Server size={12} /> : <Laptop size={12} />}
                    {isRemoteActive
                      ? authRequired
                        ? '远程团队服务端（需登录）'
                        : '免登录远程服务'
                      : '本地单机（免登录）'}
                  </span>
                );
              })()}
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                padding: '10px 12px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
              }}
            >
              <span style={{ color: 'var(--color-text-secondary)' }}>服务健康状态</span>
              <span className={statusBadge.cls}>{statusBadge.text}</span>
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                padding: '10px 12px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
              }}
            >
              <span style={{ color: 'var(--color-text-secondary)' }}>登录与权限机制</span>
              <span style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                {authRequired ? '需账号密码登录 · 启用角色与权限' : '免登录直通工作台'}
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                padding: '10px 12px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
              }}
            >
              <span style={{ color: 'var(--color-text-secondary)' }}>数据库引擎</span>
              <span style={{ fontWeight: 500, color: 'var(--color-text)' }}>{effectiveDbLabel}</span>
            </div>

            <div
              style={{
                padding: '10px 12px',
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
              }}
            >
              <div style={{ color: 'var(--color-text-secondary)', marginBottom: '4px', fontSize: '12px' }}>
                当前服务地址
              </div>
              <code
                style={{
                  fontSize: '12px',
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--color-text)',
                  wordBreak: 'break-all',
                }}
              >
                {connActiveApiBase}
              </code>
            </div>

            {connActiveMode === 'local' && (
              <>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '10px 12px',
                    background: 'var(--color-surface-subtle)',
                    border: '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-md)',
                  }}
                >
                  <span style={{ color: 'var(--color-text-secondary)' }}>本地服务访问范围</span>
                  <span className={`bm-badge ${connActiveAllowLan ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                    <Globe size={12} />
                    <span>
                      {isExternalLocalBackend
                        ? '由外部服务决定'
                        : connActiveAllowLan
                          ? `允许局域网同事访问（端口 ${activeListenPort}）`
                          : `仅本电脑使用（端口 ${activeListenPort}）`}
                    </span>
                  </span>
                </div>

                <div
                  style={{
                    padding: '10px 12px',
                    background: 'var(--color-surface-subtle)',
                    border: '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-md)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                    }}
                  >
                    <span style={{ color: 'var(--color-text-secondary)', fontSize: '12px' }}>
                      浏览器访问地址
                    </span>
                    <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                      {connActiveAllowLan ? '支持本机及局域网浏览器访问' : '仅本机浏览器可访问'}
                    </span>
                  </div>

                  {[
                    { label: '本机', url: localBrowserUrl },
                    ...lanBrowserUrls.map((url) => ({ label: '局域网', url })),
                  ].map((item) => (
                    <div
                      key={item.url}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '6px 8px',
                        borderRadius: '6px',
                        background: 'var(--color-surface)',
                        border: '1px solid var(--color-border)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
                        <span
                          className={`bm-badge ${item.label === '局域网' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                          style={{ fontSize: '11px', height: '20px', padding: '0 6px', flexShrink: 0 }}
                        >
                          {item.label}
                        </span>
                        <code
                          style={{
                            fontSize: '12px',
                            fontFamily: 'var(--font-mono)',
                            color: 'var(--color-text)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={item.url}
                        >
                          {item.url}
                        </code>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                        <button
                          type="button"
                          onClick={() => void handleCopyBrowserUrl(item.url)}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          style={{ width: '26px', height: '26px' }}
                          title={copiedBrowserUrl === item.url ? '已复制' : '复制地址'}
                          aria-label={`复制 ${item.url}`}
                        >
                          {copiedBrowserUrl === item.url ? (
                            <Check size={13} color="var(--color-success)" />
                          ) : (
                            <Copy size={13} />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenBrowserUrl(item.url)}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          style={{ width: '26px', height: '26px' }}
                          title="在浏览器打开"
                          aria-label={`在浏览器打开 ${item.url}`}
                        >
                          <ExternalLink size={13} />
                        </button>
                      </div>
                    </div>
                  ))}

                  {connActiveAllowLan && lanBrowserUrls.length === 0 && (
                    <div style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
                      暂未检测到局域网 IPv4 地址，请检查网络连接后点击上方「刷新状态」。
                    </div>
                  )}

                  {connBackendStatus?.webHosted === false && (
                    <div style={{ fontSize: '11.5px', color: 'var(--color-warning-hover)' }}>
                      当前为开发调试环境，暂未生成浏览器静态页面，使用正式安装包后即可直接在浏览器打开完整页面。
                    </div>
                  )}
                </div>
              </>
            )}

            {portFallbackReason && (
              <div className="bm-callout bm-callout-info" style={{ fontSize: '12px', padding: '9px 12px' }}>
                <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{portFallbackReason}</span>
              </div>
            )}

            {(localBackendError || (!connHealth && !isLocalStarting && !connHealthChecking && connHealthError)) && (
              <div className="bm-callout bm-callout-warning" style={{ fontSize: '12px', padding: '9px 12px' }}>
                <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{localBackendError || connHealthError}</span>
              </div>
            )}

            {isElectron && connActiveMode === 'local' && (
              <div style={{ display: 'flex', gap: '8px', marginTop: '4px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={handleRestartLocalBackend}
                  disabled={connRestarting}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <RefreshCw size={12} style={connRestarting ? { animation: 'spin 1s linear infinite' } : undefined} />
                  <span>{connRestarting ? '重启中...' : '重启本地内置服务'}</span>
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    );
  };

  const renderPreferencesTab = () => {
    const genModeOptions: Array<{ value: DefaultGenMode; label: string; desc: string }> = [
      {
        value: 'A',
        label: '结合企业知识库 + 大纲编写（推荐）',
        desc: '优先引用企业知识库素材，按招标大纲撰写。',
      },
      {
        value: 'B',
        label: '严格仅用企业知识库（客观资质专用）',
        desc: '严格依据企业知识库原文整理，不自由发挥。',
      },
      {
        value: 'C',
        label: '按招标要求与大纲编写（无需知识库）',
        desc: '无企业知识库时，按招标要求与大纲撰写。',
      },
      {
        value: 'D',
        label: '自由发散扩充构思（亮点方案适用）',
        desc: '自由拓展技术亮点与创新服务方案。',
      },
    ];

    const lookbackOptions = [
      { value: 24, label: '近 24 小时（最近 1 天）' },
      { value: 72, label: '近 72 小时（最近 3 天 · 推荐）' },
      { value: 168, label: '近 168 小时（最近 7 天）' },
      { value: 336, label: '近 336 小时（最近 14 天）' },
    ];

    const thresholdPresets = [
      { value: 50, label: '50% 宽泛' },
      { value: 65, label: '65% 推荐' },
      { value: 75, label: '75% 精准' },
      { value: 85, label: '85% 严格' },
    ];

    const applyPatch = (patch: Parameters<typeof updatePreferences>[0]) => {
      updatePreferences(patch);
      flashPrefsNotice('已自动保存生效');
    };

    const handleResetPrefs = () => {
      resetPreferences();
      flashPrefsNotice('已恢复默认推荐值');
    };

    const applyIllustrationSync = (patch: { defaultIllustrationSize?: string; defaultRemoveWatermark?: boolean }) => {
      applyPatch(patch);
      const nextSize = patch.defaultIllustrationSize ?? defaultIllustrationSize;
      const nextRemoveWatermark = patch.defaultRemoveWatermark ?? defaultRemoveWatermark;
      setImgBindDraft((prev) => ({
        ...prev,
        default_size: nextSize,
        remove_watermark: nextRemoveWatermark,
      }));
      if (canManageLlm && hubBindings.image.provider_id) {
        void llmApi
          .updateModelBinding('image', {
            provider_id: hubBindings.image.provider_id,
            model: hubBindings.image.model || '',
            config: {
              default_size: nextSize,
              remove_watermark: nextRemoveWatermark,
            },
          })
          .then(() => {
            setHubBindings((prev) => ({
              ...prev,
              image: {
                ...prev.image,
                config: {
                  ...(prev.image.config || {}),
                  default_size: nextSize,
                  remove_watermark: nextRemoveWatermark,
                },
              },
            }));
          })
          .catch(() => undefined);
      }
    };

    const selectedGenModeMeta =
      genModeOptions.find((item) => item.value === defaultGenMode) || genModeOptions[0];

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {/* 顶部紧凑操作栏 */}
        <div className="bm-head">
          <div className="bm-head-row">
            <div className="bm-head-title">
              <h3 className="bm-section-title" style={{ margin: 0 }}>
                <SlidersHorizontal size={15} color="var(--color-primary)" />
                <span>运行参数设置</span>
              </h3>
            </div>
            <div className="bm-head-actions">
              <button
                type="button"
                onClick={handleResetPrefs}
                className="bm-btn bm-btn-secondary bm-btn-sm"
                style={{ flexShrink: 0 }}
              >
                <RotateCcw size={13} />
                <span>恢复默认推荐值</span>
              </button>
            </div>
          </div>
          <div className="bm-head-meta">
            <span className="bm-badge bm-badge-success" style={{ fontSize: '11px' }}>
              <CheckCircle2 size={11} /> 自动保存生效
            </span>
            {prefsNotice && (
              <span className="bm-badge bm-badge-primary" style={{ fontSize: '11px' }}>
                <Check size={11} /> {prefsNotice}
              </span>
            )}
          </div>
        </div>

        {/* 分组 1：标书生成与任务并行策略 */}
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ borderBottom: '1px solid var(--color-border)', paddingBottom: '10px', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Zap size={16} color="var(--color-primary)" />
            <h3 className="bm-section-title" style={{ margin: 0 }}>
              1. 标书生成与任务并行策略
            </h3>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
              gap: '16px',
            }}
          >
            {/* 一键批量生成并行章节数 */}
            <div
              style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'var(--color-bg)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label htmlFor="pref-batch-concurrency" className="bm-label" style={{ margin: 0 }}>
                一键批量生成并行章节数
              </label>
              <select
                id="pref-batch-concurrency"
                value={batchChapterConcurrency}
                onChange={(e) => applyPatch({ batchChapterConcurrency: Number(e.target.value) })}
                className="bm-select"
              >
                <option value={1}>1 章（逐章顺序生成，最稳妥）</option>
                <option value={2}>2 章同时生成</option>
                <option value={3}>3 章同时生成（推荐）</option>
                <option value={4}>4 章同时生成</option>
                <option value={5}>5 章同时生成（适合高配额接口）</option>
              </select>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                同时撰写的章节数，接口限流时建议调低。
              </div>
            </div>

            {/* 智能流水线最大并行数 */}
            <div
              style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'var(--color-bg)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label htmlFor="pref-pipeline-concurrency" className="bm-label" style={{ margin: 0 }}>
                智能流水线最大并行数
              </label>
              <select
                id="pref-pipeline-concurrency"
                value={pipelineConcurrency}
                onChange={(e) => applyPatch({ pipelineConcurrency: Number(e.target.value) })}
                className="bm-select"
              >
                <option value={1}>1 路（顺序执行）</option>
                <option value={2}>2 路并行</option>
                <option value={3}>3 路并行（推荐）</option>
                <option value={4}>4 路并行</option>
                <option value={5}>5 路并行</option>
              </select>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                智能流水线多任务环节的最大并发路数。
              </div>
            </div>
          </div>

          {/* 默认章节编写方式 */}
          <div
            style={{
              padding: '14px',
              borderRadius: '10px',
              background: 'var(--color-bg)',
              border: '1px solid var(--color-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <label htmlFor="pref-default-gen-mode" className="bm-label" style={{ margin: 0 }}>
              默认章节编写方式
            </label>
            <select
              id="pref-default-gen-mode"
              value={defaultGenMode}
              onChange={(e) => applyPatch({ defaultGenMode: e.target.value as DefaultGenMode })}
              className="bm-select"
              style={{ maxWidth: '460px' }}
            >
              {genModeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
              {selectedGenModeMeta.desc}
            </div>
          </div>

          {/* 按建议重写时默认保留历次修改要求 */}
          <div
            style={{
              padding: '14px',
              borderRadius: '10px',
              background: 'var(--color-bg)',
              border: '1px solid var(--color-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                按建议重写时默认保留历次修改要求
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px', lineHeight: 1.5 }}>
                重写时自动携带历次修改约束，防止旧要求丢失。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={defaultApplyRevisionHistory}
              aria-label="按建议重写时默认保留历次修改要求"
              onClick={() => applyPatch({ defaultApplyRevisionHistory: !defaultApplyRevisionHistory })}
              className={`bm-switch${defaultApplyRevisionHistory ? ' is-checked' : ''}`}
              style={{ flexShrink: 0 }}
            >
              <span className="bm-switch-thumb" />
            </button>
          </div>
        </section>

        {/* 分组 2：AI 自动配图默认设置 */}
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ borderBottom: '1px solid var(--color-border)', paddingBottom: '10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <ImageIcon size={16} color="var(--color-primary)" />
              <h3 className="bm-section-title" style={{ margin: 0 }}>
                2. AI 自动配图默认设置
              </h3>
            </div>
            {canManageLlm && (
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                默认配图尺寸与去水印设置已与「模型配置 → AI 自动配图」自动联动同步
              </span>
            )}
          </div>

          <div
            style={{
              padding: '14px',
              borderRadius: '10px',
              background: 'var(--color-bg)',
              border: '1px solid var(--color-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                默认开启章节自动配图
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px', lineHeight: 1.5 }}>
                写标时默认自动配图，关闭可节省生图额度。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={defaultEnableIllustration}
              aria-label="默认开启章节自动配图"
              onClick={() => applyPatch({ defaultEnableIllustration: !defaultEnableIllustration })}
              className={`bm-switch${defaultEnableIllustration ? ' is-checked' : ''}`}
              style={{ flexShrink: 0 }}
            >
              <span className="bm-switch-thumb" />
            </button>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
              gap: '16px',
            }}
          >
            <div
              style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'var(--color-bg)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label htmlFor="pref-illustration-size" className="bm-label" style={{ margin: 0 }}>
                默认配图尺寸
              </label>
              <select
                id="pref-illustration-size"
                value={defaultIllustrationSize}
                onChange={(e) => applyIllustrationSync({ defaultIllustrationSize: e.target.value })}
                className="bm-select"
              >
                {IMAGE_SIZE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                正文插图默认尺寸比例，推荐横版 16:9（修改后全局同步生效）。
              </div>
            </div>

            <div
              style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'var(--color-bg)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '16px',
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                  自动去水印
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px', lineHeight: 1.5 }}>
                  生图时自动请求无水印版本（修改后全局同步生效）。
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={defaultRemoveWatermark}
                aria-label="自动去水印"
                onClick={() => applyIllustrationSync({ defaultRemoveWatermark: !defaultRemoveWatermark })}
                className={`bm-switch${defaultRemoveWatermark ? ' is-checked' : ''}`}
                style={{ flexShrink: 0 }}
              >
                <span className="bm-switch-thumb" />
              </button>
            </div>
          </div>
        </section>

        {/* 分组 3：标讯采集与筛选默认设置 */}
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ borderBottom: '1px solid var(--color-border)', paddingBottom: '10px', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Globe size={16} color="var(--color-primary)" />
            <h3 className="bm-section-title" style={{ margin: 0 }}>
              3. 标讯采集与筛选默认设置
            </h3>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
              gap: '16px',
            }}
          >
            <div
              style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'var(--color-bg)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label htmlFor="pref-news-lookback" className="bm-label" style={{ margin: 0 }}>
                默认回溯时间范围
              </label>
              <select
                id="pref-news-lookback"
                value={defaultNewsLookbackHours}
                onChange={(e) => applyPatch({ defaultNewsLookbackHours: Number(e.target.value) })}
                className="bm-select"
              >
                {lookbackOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                采集时默认抓取该时间段内的新公告。
              </div>
            </div>

            <div
              style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'var(--color-bg)',
                border: '1px solid var(--color-border)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label htmlFor="pref-news-max-pages" className="bm-label" style={{ margin: 0 }}>
                单网站默认抓取深度
              </label>
              <select
                id="pref-news-max-pages"
                value={defaultNewsMaxPages}
                onChange={(e) => applyPatch({ defaultNewsMaxPages: Number(e.target.value) })}
                className="bm-select"
              >
                <option value={1}>最多 1 页（最快）</option>
                <option value={2}>最多 2 页（推荐）</option>
                <option value={3}>最多 3 页</option>
                <option value={4}>最多 4 页</option>
                <option value={5}>最多 5 页（最全）</option>
              </select>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
                单个招标栏目默认最多翻阅的页数。
              </div>
            </div>
          </div>

          <div
            style={{
              padding: '14px',
              borderRadius: '10px',
              background: 'var(--color-bg)',
              border: '1px solid var(--color-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                flexWrap: 'wrap',
              }}
            >
              <label htmlFor="pref-ai-pick-threshold" className="bm-label" style={{ margin: 0 }}>
                AI 挑标与筛选默认匹配度门槛
              </label>
              <span
                className="bm-badge bm-badge-primary"
                style={{ fontVariantNumeric: 'tabular-nums', fontSize: '12px' }}
              >
                ≥ {defaultAiPickThreshold}% 匹配推荐
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <input
                id="pref-ai-pick-threshold"
                type="range"
                min={30}
                max={95}
                step={5}
                value={defaultAiPickThreshold}
                onChange={(e) => applyPatch({ defaultAiPickThreshold: Number(e.target.value) })}
                style={{ flex: '1 1 220px', accentColor: 'var(--color-primary)', cursor: 'pointer' }}
              />
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                {thresholdPresets.map((preset) => {
                  const isSelected = defaultAiPickThreshold === preset.value;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => applyPatch({ defaultAiPickThreshold: preset.value })}
                      className={`bm-btn bm-btn-sm ${isSelected ? 'bm-btn-primary' : 'bm-btn-secondary'}`}
                      style={{ height: '26px', padding: '0 10px', fontSize: '11.5px' }}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
              AI 挑标与监控筛选分数线，越高越严格（默认 65%）。
            </div>
          </div>
        </section>
      </div>
    );
  };

  const tabs: Array<{ key: SettingsTab; label: string; icon: React.ReactNode; count?: number }> = [
    ...(canManageLlm
      ? [{ key: 'llm' as SettingsTab, label: '模型配置', icon: <Cpu size={14} />, count: hubProviders.length || undefined }]
      : []),
    ...(canViewUsage
      ? [{ key: 'usage' as SettingsTab, label: '调用与用量统计', icon: <BarChart3 size={14} /> }]
      : []),
    { key: 'preferences', label: '运行参数设置', icon: <SlidersHorizontal size={14} /> },
    { key: 'templates', label: '样式模板', icon: <BookOpen size={14} />, count: templateCount || undefined },
    ...(canManageAgents
      ? [{ key: 'agents' as SettingsTab, label: '智能体模型配置', icon: <Bot size={14} />, count: agents.length || undefined }]
      : []),
    ...(canManageRbac
      ? [
          { key: 'users' as SettingsTab, label: '用户管理', icon: <Users size={14} />, count: rbacUsers.length || undefined },
          { key: 'rbac' as SettingsTab, label: '权限管理', icon: <Shield size={14} />, count: rbacRoles.length || undefined },
        ]
      : []),
    ...(isElectron
      ? [{ key: 'connection' as SettingsTab, label: '服务连接', icon: <Server size={14} /> }]
      : []),
  ];

  const hasAdminSettingTabs = canManageLlm || canViewUsage || canManageAgents || canManageRbac;

  return (
    <div className="bm-page">
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <h2 className="bm-page-title">平台设置</h2>
          <p className="bm-page-subtitle">
            {hasAdminSettingTabs
              ? '管理模型密钥、用量统计、运行参数、样式模板、智能体与 Skill 及成员权限'
              : '设置个人运行参数与浏览全站排版样式模板'}
          </p>
        </div>
      </div>

      <div
        className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
        role="tablist"
        aria-label="平台设置分类"
        style={
          isMobile
            ? {
                alignSelf: 'stretch',
                width: '100%',
                maxWidth: '100%',
                overflowX: 'auto',
                flexWrap: 'nowrap',
                whiteSpace: 'nowrap',
              }
            : { alignSelf: 'flex-start', flexWrap: 'wrap' }
        }
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.key;
          const tabTips: Record<SettingsTab, string> = {
            llm: '配置 AI 供应商、密钥及默认对话/检索/配图模型。',
            usage: '查看大语言模型、向量检索与 AI 生图的调用次数、Token 与张数统计。',
            agents: '配置各智能体的模型路由、上下文窗口、记忆轮数、提示词及绑定的 Skill。',
            preferences: '设置并发速度、编写模式、配图与标讯采集默认值。',
            templates: '管理标书导出与 Word 排版共用的版式样式模板，支持查看内置规范与自定义配置。',
            connection: '切换单机或远程团队服务，管理局域网访问。',
            users: '管理团队账号与启停状态。',
            rbac: '配置角色权限范围。',
          };
          return (
            <Tooltip key={tab.key} title={tab.label} content={tabTips[tab.key]}>
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => handleSelectTab(tab.key)}
                className={`bm-segmented-item${isActive ? ' is-active' : ''}`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && <span className="bm-tab-count">{tab.count}</span>}
              </button>
            </Tooltip>
          );
        })}
      </div>

      {activeTab === 'users' && canManageRbac && renderUsersTab()}
      {activeTab === 'rbac' && canManageRbac && renderRbacTab()}
      {activeTab === 'agents' && canManageAgents && (
        <AgentSkillSettingsPanel
          agents={agents}
          skills={skills}
          hubProviders={hubProviders}
          defaultLlmProviderId={hubBindings.llm.provider_id}
          defaultLlmModel={hubBindings.llm.model}
          initialView={agentsInitialView}
          onViewChange={handleAgentSkillViewChange}
          onAgentsChange={setAgents}
          onRefreshAll={refreshAgentsAndSkills}
          onNavigateToLlm={canManageLlm ? () => handleSelectTab('llm') : undefined}
          onDirtyChange={setAgentsDirty}
        />
      )}
      {activeTab === 'llm' && canManageLlm && renderLLMTab()}
      {activeTab === 'usage' && canViewUsage && renderUsageTab()}
      {activeTab === 'templates' && (
        <StyleTemplateSettingsPanel
          initialTemplate={searchParams.get('template') || undefined}
          onTemplateCountChange={setTemplateCount}
          onDirtyChange={setTemplatesDirty}
        />
      )}
      {activeTab === 'connection' && isElectron && renderConnectionTab()}
      {activeTab === 'preferences' && renderPreferencesTab()}
    </div>
  );
}
