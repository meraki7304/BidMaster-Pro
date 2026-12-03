import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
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
import SearchableModelSelect, { type ModelOptionGroup } from '../components/common/SearchableModelSelect';
import Tooltip from '../components/common/Tooltip';
import { confirmDialog } from '@/components/common/ConfirmDialog';
import StyleTemplateSettingsPanel from '../components/settings/StyleTemplateSettingsPanel';
import AgentSkillSettingsPanel, {
  type AgentSkillPanelView,
} from '../components/settings/AgentSkillSettingsPanel';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Alert, AlertAction, AlertClose, AlertDescription } from '@/components/ui/alert';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Slider } from '@/components/ui/slider';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty } from '@/components/ui/empty';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Item, ItemActions, ItemButton, ItemGroup } from '@/components/ui/item';
import { useResponsive } from '@/hooks/useResponsive';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import IconTile from '@/components/common/IconTile';
import SectionHeader from '@/components/common/SectionHeader';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { toneBorder, type AccentTone, type Tone } from '@/lib/tone';

type SettingsTab = SettingsTabKey;

// 用量明细表的紧凑单元格：保持原有密度（不随 Table 默认在桌面端放宽内边距）
const USAGE_TH = 'p-2.5 md:p-2.5';
const USAGE_TD = 'p-2.5 md:p-2.5';
// 最近调用流水表：首尾列左右稍宽
const RECENT_CALL_CELL = 'p-2 text-2xs md:p-2';
const RECENT_CALL_EDGE_CELL = 'px-2.5 py-2 text-2xs md:px-2.5 md:py-2';

// 服务连接页签里“本地单机 / 远程服务器”二选一的卡片式按钮
const CONN_MODE_OPTION_CLASS =
  'h-auto flex-col items-stretch justify-start gap-0 rounded-lg bg-card px-3.5 py-3 text-left font-normal whitespace-normal shadow-none hover:not-disabled:bg-card';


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

const CAPABILITY_META: Record<ModelCapability, { label: string; shortLabel: string }> = {
  llm: { label: '对话模型', shortLabel: '对话' },
  embedding: { label: '检索模型', shortLabel: '检索' },
  image: { label: '配图模型', shortLabel: '配图' },
};

/** 各能力的取色（对话 = 主色、检索 = 绿、配图 = 紫），类名写完整字面量供 Tailwind 扫描 */
const CAPABILITY_CLASS: Record<
  ModelCapability,
  { pill: string; text: string; solid: string; border: string; borderTop: string }
> = {
  llm: {
    pill: 'border-primary-border bg-primary-soft text-primary-strong',
    text: 'text-primary-strong',
    solid: 'border-primary bg-primary text-primary-foreground',
    border: 'border-primary-border',
    borderTop: 'border-t-primary',
  },
  embedding: {
    pill: 'border-success-border bg-success-soft text-success-strong',
    text: 'text-success-strong',
    solid: 'border-success bg-success text-success-foreground',
    border: 'border-success-border',
    borderTop: 'border-t-success',
  },
  image: {
    pill: 'border-violet-border bg-violet-soft text-violet-strong',
    text: 'text-violet-strong',
    solid: 'border-violet bg-violet text-primary-foreground',
    border: 'border-violet-border',
    borderTop: 'border-t-violet',
  },
};

const BUILTIN_PROVIDER_GUIDES: Record<
  string,
  { tagline: string; keyUrl: string; keyUrlLabel: string; preferredLlmKeywords: string[]; preferredEmbKeywords: string[] }
> = {
  siliconflow: {
    tagline: '一站式模型平台：配置 1 个密钥即可同时用于写标对话、知识库检索与 AI 配图',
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

function isFeishuPlaceholderEmail(email?: string | null): boolean {
  return (email || '').endsWith('@feishu.local');
}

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

/**
 * 模型平台图标的配色。前五个是第三方品牌标识的品牌色，不随界面主题变化；
 * 最后两个（内置的其他平台、自定义平台）是本项目的通用图标，引用设计令牌。
 * bg / border 是图标底块，其余是图形各部分的填充或描边色。
 */
const PROVIDER_BRAND_COLORS = {
  siliconflow: {
    bg: 'linear-gradient(135deg, #eef2ff 0%, #e0e7ff 100%)', // ui-gate-allow: 品牌色
    border: '#c7d2fe', // ui-gate-allow: 品牌色
    wave1: '#4f46e5', // ui-gate-allow: 品牌色
    wave2: '#6366f1', // ui-gate-allow: 品牌色
    wave3: '#818cf8', // ui-gate-allow: 品牌色
  },
  deepseek: {
    bg: 'linear-gradient(135deg, #eff6ff 0%, #dbeafe 100%)', // ui-gate-allow: 品牌色
    border: '#93c5fd', // ui-gate-allow: 品牌色
    body: '#2563eb', // ui-gate-allow: 品牌色
    tail: '#1d4ed8', // ui-gate-allow: 品牌色
    eye: 'white',
  },
  dashscope: {
    bg: 'linear-gradient(135deg, #fff7ed 0%, #ffedd5 100%)', // ui-gate-allow: 品牌色
    border: '#fdba74', // ui-gate-allow: 品牌色
    top: '#f97316', // ui-gate-allow: 品牌色
    middle: '#ea580c', // ui-gate-allow: 品牌色
    bottom: '#fb923c', // ui-gate-allow: 品牌色
  },
  volcengine: {
    bg: 'linear-gradient(135deg, #eff6ff 0%, #e0f2fe 100%)', // ui-gate-allow: 品牌色
    border: '#7dd3fc', // ui-gate-allow: 品牌色
    mountain: '#0284c7', // ui-gate-allow: 品牌色
    peak: '#38bdf8', // ui-gate-allow: 品牌色
    sun: '#f97316', // ui-gate-allow: 品牌色
  },
  openai: {
    bg: 'linear-gradient(135deg, #ecfdf5 0%, #d1fae5 100%)', // ui-gate-allow: 品牌色
    border: '#6ee7b7', // ui-gate-allow: 品牌色
    node: '#0f766e', // ui-gate-allow: 品牌色
    spoke: '#0d9488', // ui-gate-allow: 品牌色
  },
  /** 内置的其他平台（通用图标：主色浅底） */
  builtinGateway: {
    bg: 'linear-gradient(135deg, var(--primary-soft) 0%, color-mix(in srgb, var(--primary-border) 40%, var(--primary-soft)) 100%)',
    border: 'var(--primary-border)',
  },
  /** 自定义平台 / 通用网关（通用图标：teal 类别色） */
  customGateway: {
    bg: 'linear-gradient(135deg, var(--teal-soft) 0%, color-mix(in srgb, var(--teal-border) 45%, var(--teal-soft)) 100%)',
    border: 'var(--teal-border)',
    node: 'var(--teal)',
    link: 'color-mix(in srgb, var(--teal) 55%, var(--teal-border))',
  },
} as const;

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

  // 图标尺寸由调用方按场景传入，底块的宽高、圆角随之计算
  const badge = (colors: { bg: string; border: string }, svg: React.ReactNode) => (
    <span
      className="inline-flex shrink-0 items-center justify-center border"
      style={{
        width: `${size}px`,
        height: `${size}px`,
        borderRadius: `${radius}px`,
        background: colors.bg,
        borderColor: colors.border,
      }}
    >
      {svg}
    </span>
  );

  if (id === 'siliconflow') {
    const c = PROVIDER_BRAND_COLORS.siliconflow;
    return badge(
      c,
      <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M5 8.5C7.2 5.8 11.2 5.2 14.5 6.8C16.8 7.9 18.4 7.7 19.5 6.5" stroke={c.wave1} strokeWidth="2.3" strokeLinecap="round" />
        <path d="M4.5 12.5C7.5 10.2 11.5 10.2 14.5 12C16.8 13.4 18.5 13 19.8 11.6" stroke={c.wave2} strokeWidth="2.3" strokeLinecap="round" />
        <path d="M5.5 16.8C8.1 15 11.7 15.2 14.4 16.9C16.4 18.1 18.2 17.8 19.5 16.5" stroke={c.wave3} strokeWidth="2.3" strokeLinecap="round" />
      </svg>,
    );
  }

  if (id === 'deepseek') {
    const c = PROVIDER_BRAND_COLORS.deepseek;
    return badge(
      c,
      <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path
          d="M4.5 14.5C5.2 9.5 9.2 6.5 13.8 6.8C16.8 7 19.2 8.8 20 11.5C17.8 11.3 16.2 12.2 15.2 13.8C13.9 16 11.5 17.5 8.5 17.5C6.5 17.5 5 16.3 4.5 14.5Z"
          fill={c.body}
        />
        <path d="M16.5 10.5C17.6 8.3 19.4 7 21 6.5C20.5 8.5 20.1 10.1 18.8 11.6" stroke={c.tail} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="10.2" cy="11.6" r="1.2" fill={c.eye} />
      </svg>,
    );
  }

  if (id === 'dashscope') {
    const c = PROVIDER_BRAND_COLORS.dashscope;
    return badge(
      c,
      <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M12 3.5L20 9L12 14.5L4 9L12 3.5Z" fill={c.top} />
        <path d="M4.5 13.5L12 18.5L19.5 13.5" stroke={c.middle} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M7.5 17.2L12 20.2L16.5 17.2" stroke={c.bottom} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>,
    );
  }

  if (id === 'volcengine') {
    const c = PROVIDER_BRAND_COLORS.volcengine;
    return badge(
      c,
      <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3.5 18L10 6.5L14.8 15L17.2 11.2L20.8 18H3.5Z" fill={c.mountain} />
        <path d="M10 6.5L12.5 10.8L9.8 12.2L8.2 9.8L10 6.5Z" fill={c.peak} />
        <circle cx="16.8" cy="6.8" r="2" fill={c.sun} />
      </svg>,
    );
  }

  if (id === 'openai') {
    const c = PROVIDER_BRAND_COLORS.openai;
    return badge(
      c,
      <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="3" stroke={c.node} strokeWidth="1.9" />
        <path d="M12 4.2V9M12 15V19.8M5.2 8.1L9.4 10.5M14.6 13.5L18.8 15.9M18.8 8.1L14.6 10.5M9.4 13.5L5.2 15.9" stroke={c.spoke} strokeWidth="1.9" strokeLinecap="round" />
        <circle cx="12" cy="4.2" r="1.5" fill={c.node} />
        <circle cx="18.8" cy="8.1" r="1.5" fill={c.node} />
        <circle cx="18.8" cy="15.9" r="1.5" fill={c.node} />
        <circle cx="12" cy="19.8" r="1.5" fill={c.node} />
        <circle cx="5.2" cy="15.9" r="1.5" fill={c.node} />
        <circle cx="5.2" cy="8.1" r="1.5" fill={c.node} />
      </svg>,
    );
  }

  // 自定义供应商 / 通用网关图标
  const gateway = PROVIDER_BRAND_COLORS.customGateway;
  return badge(
    isBuiltin ? PROVIDER_BRAND_COLORS.builtinGateway : gateway,
    <svg width={innerSize} height={innerSize} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="6.5" cy="12" r="2.3" stroke={gateway.node} strokeWidth="2" />
      <circle cx="17.5" cy="7" r="2.3" stroke={gateway.node} strokeWidth="2" />
      <circle cx="17.5" cy="17" r="2.3" stroke={gateway.node} strokeWidth="2" />
      <path d="M8.7 11L15.3 8M8.7 13L15.3 16" stroke={gateway.link} strokeWidth="1.9" strokeLinecap="round" />
    </svg>,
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
  const [searchParams, setSearchParams] = useSearchParams();
  const { isMobile } = useResponsive();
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
  // 配图默认值同步到服务端绑定配置失败时的提示（本机偏好已保存）
  const [illustrationSyncError, setIllustrationSyncError] = useState<string | null>(null);
  const illustrationSyncSeqRef = useRef(0);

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
  // 「高级网络设置」折叠区：用户未手动展开 / 收起时（null），已自定义端口或开启局域网访问就自动展开
  const [connAdvancedOpen, setConnAdvancedOpen] = useState<boolean | null>(null);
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
  const [imgBindDraft, setImgBindDraft] = useState({ provider_id: '', model: '' });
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
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsLoadError, setAgentsLoadError] = useState<string | null>(null);

  const [rbacRoles, setRbacRoles] = useState<RbacRole[]>([]);
  const [rbacPermissions, setRbacPermissions] = useState<RbacPermission[]>([]);
  const [rbacUsers, setRbacUsers] = useState<RbacUser[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [rbacLoading, setRbacLoading] = useState(false);
  // 角色/权限/用户列表加载失败信息（与操作反馈 rbacMessage 分开，避免把加载失败显示成空列表）
  const [rbacLoadError, setRbacLoadError] = useState<string | null>(null);
  const [rbacIniting, setRbacIniting] = useState(false);
  const [rbacMessage, setRbacMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(new Set());
  const categoriesInitializedRef = useRef(false);
  const [permMutationBusy, setPermMutationBusy] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [userSaving, setUserSaving] = useState(false);
  const [userDialogError, setUserDialogError] = useState('');
  const [userDialogNotice, setUserDialogNotice] = useState('');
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
    if (canManageAgents) {
      setAgentsLoading(true);
    }
    try {
      const [, skillsRes, usageRes, agentsRes] = await Promise.allSettled([
        canManageLlm
          ? loadModelHub({ forceSyncBindings: forceSync, syncEditorDraft: forceSync })
          : Promise.resolve(),
        canManageAgents ? skillApi.list() : Promise.resolve(null),
        canViewUsage ? llmApi.getUsage() : Promise.resolve(null),
        canManageAgents ? llmApi.listAgentModels() : Promise.resolve(null),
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
      if (canManageAgents) {
        const agentsFailure =
          agentsRes.status === 'rejected'
            ? getApiErrorMessage(agentsRes.reason, '加载智能体列表失败')
            : skillsRes.status === 'rejected'
              ? getApiErrorMessage(skillsRes.reason, '加载技能列表失败')
              : null;
        setAgentsLoadError(agentsFailure);
      }
    } catch (e) {
      console.error('加载配置失败', e);
    } finally {
      if (canManageAgents) {
        setAgentsLoading(false);
      }
    }
  }, [canManageLlm, canManageAgents, canViewUsage, loadModelHub]);

  const refreshAgentsAndSkills = useCallback(async () => {
    if (!canManageAgents) return;
    setAgentsLoading(true);
    try {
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
      setAgentsLoadError(
        agentsRes.status === 'rejected'
          ? getApiErrorMessage(agentsRes.reason, '加载智能体列表失败')
          : skillsRes.status === 'rejected'
            ? getApiErrorMessage(skillsRes.reason, '加载技能列表失败')
            : null,
      );
    } finally {
      setAgentsLoading(false);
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
      setRbacLoadError(errors[0] || null);
    } catch (e: unknown) {
      setRbacLoadError(getApiErrorMessage(e, '加载用户与权限数据失败'));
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

  // 默认模型卡片：草稿与已保存绑定（hubBindings）不一致即视为未保存
  const bindingDrafts: Record<ModelCapability, { provider_id: string; model: string }> = {
    llm: llmBindDraft,
    embedding: embBindDraft,
    image: imgBindDraft,
  };
  const isBindingDraftDirty = (cap: ModelCapability): boolean => {
    const draft = bindingDrafts[cap];
    const saved = hubBindings[cap];
    return draft.provider_id !== (saved.provider_id || '') || draft.model !== (saved.model || '');
  };
  const hasDirtyBindingDraft = (): boolean =>
    (['llm', 'embedding', 'image'] as ModelCapability[]).some(isBindingDraftDirty);

  const resetBindingDrafts = () => {
    setLlmBindDraft({ provider_id: hubBindings.llm.provider_id || '', model: hubBindings.llm.model || '' });
    setEmbBindDraft({
      provider_id: hubBindings.embedding.provider_id || '',
      model: hubBindings.embedding.model || '',
    });
    setImgBindDraft({ provider_id: hubBindings.image.provider_id || '', model: hubBindings.image.model || '' });
    setBindFeedback({ llm: null, embedding: null, image: null });
  };

  // 确认框等待期间异步数据可能刷新（平台列表、已保存的默认绑定），确认后经此读取最新状态
  const latestForConfirmRef = useRef({ activeTab, hubProviders, hasDirtyBindingDraft, resetBindingDrafts });
  useEffect(() => {
    latestForConfirmRef.current = { activeTab, hubProviders, hasDirtyBindingDraft, resetBindingDrafts };
  });

  const handleSelectTab = async (tab: SettingsTab) => {
    if (tab === activeTab) return;
    if (
      (activeTab === 'agents' && agentsDirty) ||
      (activeTab === 'templates' && templatesDirty) ||
      (activeTab === 'llm' && (isProviderEditorDirty() || hasDirtyBindingDraft()))
    ) {
      const ok = await confirmDialog({
        description: '当前页面有尚未保存的修改，切换页签将丢失未保存内容，确定继续吗？',
        tone: 'danger',
      });
      if (!ok) return;
    }
    const latest = latestForConfirmRef.current;
    if (latest.activeTab === 'agents') setAgentsDirty(false);
    if (latest.activeTab === 'templates') setTemplatesDirty(false);
    if (latest.activeTab === 'llm' && latest.hasDirtyBindingDraft()) latest.resetBindingDrafts();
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
          ? `已启用「${targetProvider.name}」，默认对话模型：${chosenLlm}${autoBoundEmb ? `；默认检索模型：${autoBoundEmb}` : ''}`
          : `已保存「${targetProvider.name}」密钥，请在下方选择对话模型。`,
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
  const handleSelectProviderInPool = async (providerId: string) => {
    let target = hubProviders.find((p) => p.id === providerId);
    if (!target) return;
    // 防止重复点击当前已选中的同一供应商把未保存的草稿冲掉
    if (!isCreatingProvider && selectedProviderIdRef.current === target.id) {
      return;
    }
    if (isProviderEditorDirty()) {
      const ok = await confirmDialog({
        description: '当前平台配置有尚未保存的修改，切换平台将丢失这些修改，确定继续吗？',
        tone: 'danger',
      });
      if (!ok) return;
      target = latestForConfirmRef.current.hubProviders.find((p) => p.id === providerId);
      if (!target) return;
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

  const handleStartCreateProvider = async () => {
    if (!isCreatingProvider && isProviderEditorDirty()) {
      const ok = await confirmDialog({
        description: '当前平台配置有尚未保存的修改，新建自定义平台将丢失这些修改，确定继续吗？',
        tone: 'danger',
      });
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
              ? `检索测试成功（向量维度 ${data.dimension}）`
              : (data.message || '检索模型测试成功');
        } else if (cap === 'image') {
          message = data.message || '配图测试成功';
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
      // 配图尺寸与去水印只在「运行参数设置」中维护，这里随绑定一并写入当前偏好值
      const payload =
        cap === 'image'
          ? {
              provider_id: providerId,
              model: rawModel.trim(),
              config: {
                default_size: defaultIllustrationSize || 'landscape_16_9',
                remove_watermark: defaultRemoveWatermark,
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
      // 仅局部同步当前保存的能力绑定，绝不冲掉另外两张卡片尚未保存的草稿；保存结果由卡片状态徽标体现
      await loadModelHub({ syncBindingCap: cap, syncEditorDraft: false });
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
        text: nextEnabled ? `已启用「${activeProvider.name}」` : `已停用「${activeProvider.name}」`,
      });
    } catch (e: unknown) {
      // 失败回滚
      setProviderDraft((prev) => ({ ...prev, enabled: prevEnabled }));
      setHubProviders((prev) =>
        prev.map((p) => (p.id === activeProvider.id ? { ...p, enabled: prevEnabled } : p)),
      );
      setProviderFeedback({
        type: 'error',
        text: getApiErrorMessage(e, '更新平台启用状态失败'),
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
      setProviderFeedback({ type: 'error', text: '请至少勾选一项支持的能力（对话 / 检索 / 配图）' });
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
              ? `自定义平台已创建，已保存 ${savedCount} 个模型`
              : '自定义平台已创建，可点击「拉取并分类模型」或手动添加模型',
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
          text: `已拉取 ${totalCount} 个模型${latencyText}：对话 ${models.llm.length} · 检索 ${models.embedding.length} · 配图 ${models.image.length}（点击「创建自定义平台」一并保存）`,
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
          text: `${keyAutoSaved ? '已自动保存新密钥并拉取' : '已拉取'} ${totalCount} 个模型${latencyText}：对话 ${models.llm.length} · 检索 ${models.embedding.length} · 配图 ${models.image.length}`,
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
        text: `已添加模型「${trimmed}」到${CAPABILITY_META[providerModelTab].shortLabel}分类（创建平台时一并保存）`,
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
      setProviderFetchFeedback({ type: 'error', text: '该平台已停用，请先启用后再设为默认' });
      return;
    }
    if (!activeProvider.capabilities.includes(cap)) {
      setProviderFetchFeedback({
        type: 'error',
        text: `请先在「支持的能力」中勾选「${CAPABILITY_META[cap].label}」并保存平台配置，再设为默认`,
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
                default_size: defaultIllustrationSize || 'landscape_16_9',
                remove_watermark: defaultRemoveWatermark,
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

  // 新建用户弹窗里已填了内容（或改了默认角色）时，关闭前先确认放弃；没有改动时照常直接关
  const defaultNewUserRoleId = memberRoleObj?.id ?? userDialogRoles[0]?.id;
  const createUserDirty =
    Boolean(newUserName.trim() || newUserEmail.trim() || newUserPassword) ||
    (newUserRoleIds.length > 0 && !(newUserRoleIds.length === 1 && newUserRoleIds[0] === defaultNewUserRoleId));
  const requestCloseCreateUserDialog = async () => {
    if (userSaving) return;
    if (createUserDirty) {
      const ok = await confirmDialog({
        title: '放弃未保存的内容？',
        description: '新建用户的表单已填写了内容，关闭后这些内容将丢失。',
        confirmText: '放弃并关闭',
        tone: 'danger',
      });
      if (!ok) return;
    }
    resetCreateUserDialog();
  };

  const closeEditUserDialog = useCallback(() => {
    setEditingUserId('');
    setEditUserName('');
    setEditUserEmail('');
    setEditUserPassword('');
    setShowEditUserPassword(false);
    setEditUserRoleIds([]);
    setConfirmUnbindFeishuId('');
    setUserDialogError('');
    setUserDialogNotice('');
  }, []);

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
    if (!editingUserId) return;
    // 飞书未同步邮箱的账号使用 @feishu.local 占位邮箱，弹窗里显示为空；留空保存时沿用原占位值
    const editingTarget = rbacUsers.find((u) => u.id === editingUserId);
    const placeholderEmail = isFeishuPlaceholderEmail(editingTarget?.email) ? editingTarget!.email : '';
    const email = editUserEmail.trim() || placeholderEmail;
    if (!name) {
      setUserDialogError('请输入用户姓名');
      return;
    }
    if (email !== placeholderEmail && (!email || !EMAIL_FORMAT_REGEX.test(email))) {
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
    setUserDialogNotice('');
    try {
      await rbacApi.unbindUserIdentity(target.id, 'feishu');
      setConfirmUnbindFeishuId('');
      // 编辑弹窗仍处于打开状态，结果提示放在弹窗内，避免落在遮罩下方
      setUserDialogNotice(`已解除「${target.name}」的飞书登录绑定并强制下线`);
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
    if (rbacIniting) return;
    setRbacIniting(true);
    try {
      await rbacApi.initRbac();
      setRbacMessage({ type: 'success', text: '默认角色与权限初始化成功' });
      await loadRbacData();
    } catch (e: unknown) {
      setRbacMessage({ type: 'error', text: getApiErrorMessage(e, '初始化失败') });
    } finally {
      setRbacIniting(false);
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
      accentTone: AccentTone;
      testLabel: string;
      providerId: string;
      modelValue: string;
      middleExtra?: React.ReactNode;
    }) => {
      const { cap } = opts;
      const allGroups = buildAvailableModelGroups(cap);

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

      const isDraftDirty = isBindingDraftDirty(cap);

      // 状态徽标按已保存的绑定计算；草稿未保存时优先提示「未保存」，避免把下拉里的选择误当成已生效
      const statusBadge = ((): { text: string; tone: Tone } => {
        if (isDraftDirty) {
          return { text: '未保存', tone: 'warning' };
        }
        const savedBinding = hubBindings[cap];
        const savedProvider = hubProviders.find((p) => p.id === savedBinding.provider_id) || null;
        if (!savedProvider || (cap !== 'image' && !savedBinding.model)) {
          return { text: '未配置', tone: 'neutral' };
        }
        if (!savedProvider.enabled) {
          return { text: '平台已停用', tone: 'danger' };
        }
        if (savedProvider.configured) {
          return { text: '已就绪', tone: 'success' };
        }
        return { text: '待填写密钥', tone: 'warning' };
      })();

      const isInvalidSelection = Boolean(
        hasMeaningfulSelection && (!activeProvider || !activeProvider.enabled || !activeProvider.configured),
      );

      return (
        <Card className="h-full gap-0 px-4 md:px-5">
          {/* 卡片头部：三列严格同高单行对齐 */}
          <div
            className="mb-3.5 flex min-h-10.5 justify-between items-center gap-2.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <IconTile tone={opts.accentTone} className={cn('border', toneBorder[opts.accentTone])}>
                {opts.icon}
              </IconTile>
              <div className="min-w-0 flex-1">
                <h4
                  className="m-0 truncate text-base leading-snug font-semibold text-foreground"
                >
                  {opts.title}
                </h4>
                <p
                  className="mx-0 mt-0.5 mb-0 truncate text-xs leading-snug text-muted-foreground"
                  title={opts.subtitle}
                >
                  {opts.subtitle}
                </p>
              </div>
            </div>
            <Badge variant={statusBadge.tone}>{statusBadge.text}</Badge>
          </div>

          {/* 统一可用模型选择器（下拉内置输入筛选）：三列同 Y 轴起点 */}
          <div>
            <div
              className="mb-1.5 flex min-h-5.5 items-center"
            >
              <label className="block font-medium text-body mb-0 text-xs">
                可用模型
              </label>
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
            className="mt-2.5 mb-3.5 flex min-h-7.5 items-center"
          >
            {opts.middleExtra}
          </div>

          {/* 底部按钮行 + 反馈（严格单一主按钮层级） */}
          <div className="flex flex-col gap-2.5">
            <div className="flex gap-2">
              <Button
                variant="secondary"
                type="button"
                onClick={() => void handleTestBinding(cap)}
                disabled={testingCap || savingCap}
                className="flex-1"
              >
                {testingCap ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
                <span>{testingCap ? '测试中...' : opts.testLabel}</span>
              </Button>
              <Button
                variant={isDraftDirty ? 'primary' : 'secondary'}
                type="button"
                onClick={() => void handleSaveBinding(cap)}
                disabled={savingCap || testingCap || !isDraftDirty}
                className="flex-1"
              >
                {savingCap ? <Spinner className="size-3.5" aria-hidden="true" /> : <Save />}
                <span>{savingCap ? '保存中...' : '保存配置'}</span>
              </Button>
            </div>

            {feedback && (
              <Alert
                variant={feedback.success ? 'success' : 'danger'}
                size="sm"
              >
                {feedback.success ? <CheckCircle2 /> : <XCircle />}
                <AlertDescription className="flex flex-col gap-2">
                  <span>{feedback.message}</span>
                  {feedback.imagePreviewUrl && (
                    <div className="flex items-center gap-2">
                      <img
                        className="w-24 h-16 rounded-sm border border-success-border bg-card object-cover"
                        src={feedback.imagePreviewUrl}
                        alt="测试配图预览"
                      />
                      <span className="text-xs">配图通道正常，已返回测试样图</span>
                    </div>
                  )}
                </AlertDescription>
              </Alert>
            )}
          </div>
        </Card>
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
      <div className="flex flex-col gap-5">
        {hubError && (
          <Alert variant="danger">
            <AlertCircle />
            <AlertDescription>{hubError}</AlertDescription>
            <AlertAction>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => void loadModelHub({ forceSyncBindings: true, syncEditorDraft: true })}
              >
                重试
              </Button>
            </AlertAction>
          </Alert>
        )}

        {/* 新手快速开始引导卡：尚未配置任何可用对话模型时置顶展示，一步配通即可开写 */}
        {!hubLoading && !hasReadyLlm && activeQuickStartProvider && (
          <Card
            asChild
            className="gap-3.5 border-primary-border bg-linear-135 from-primary-soft/50 to-primary-soft px-4 md:px-5"
          >
            <section>
            <div className="flex flex-wrap justify-between items-start gap-3">
              <div className="flex flex-[1_1_320px] items-start gap-2.5">
                <div
                  className="inline-flex size-8.5 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground"
                >
                  <Sparkles className="size-5" />
                </div>
                <h3 className="mx-0 mt-2 mb-0 text-base font-bold text-foreground">
                  快速开始：只需配置 1 个对话模型即可开始写标书
                </h3>
              </div>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={async () => {
                  await handleStartCreateProvider();
                  providerPoolSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                className="shrink-0 text-primary hover:not-disabled:text-primary"
              >
                <Plus />
                <span>使用自建中转站</span>
              </Button>
            </div>

            <div
              className="grid grid-cols-1 gap-2.5 md:grid-cols-3"
            >
              {quickStartOptions.map((p) => {
                const isPicked = activeQuickStartProvider.id === p.id;
                const guide = BUILTIN_PROVIDER_GUIDES[p.id];
                return (
                  <Button
                    variant="secondary"
                    className={cn(
                      'h-auto flex-col items-stretch justify-start gap-1.5 rounded-lg px-3.5 py-3 text-left font-normal whitespace-normal',
                      isPicked
                        ? 'border-[1.5px] border-primary bg-card shadow-sm shadow-primary/10 hover:not-disabled:border-primary hover:not-disabled:bg-card'
                        : 'border-border bg-card/70 shadow-none hover:not-disabled:border-input hover:not-disabled:bg-card',
                    )}
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setQuickStartProviderId(p.id);
                      setQuickStartFeedback(null);
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="inline-flex items-center gap-2 text-sm font-semibold text-foreground">
                        <ProviderIcon providerId={p.id} isBuiltin={true} size={20} />
                        <span>{p.name}</span>
                      </span>
                      {p.id === 'siliconflow' && (
                        <Badge variant="primary" className="h-4.5 text-2xs">
                          推荐
                        </Badge>
                      )}
                    </div>
                    <div className="text-2xs leading-normal text-muted-foreground">
                      {guide?.tagline || (typeof p.extra?.description === 'string' ? p.extra.description : '预置主流平台')}
                    </div>
                  </Button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <InputGroup className="min-w-0 flex-[1_1_280px]">
                <InputGroupInput
                  type={showQuickStartKey ? 'text' : 'password'}
                  value={quickStartApiKey}
                  onChange={(e) => {
                    setQuickStartApiKey(e.target.value);
                    if (quickStartFeedback) setQuickStartFeedback(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter' && !quickStartBusy) {
                      e.preventDefault();
                      void handleQuickStartSetup();
                    }
                  }}
                  placeholder={
                    activeQuickStartProvider.has_api_key
                      ? `已保存密钥 (${activeQuickStartProvider.api_key_masked || '******'})，可直接启用`
                      : `粘贴「${activeQuickStartProvider.name}」的 API Key（sk-...）`
                  }
                  aria-label="快速配置 API Key"
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    onClick={() => setShowQuickStartKey((prev) => !prev)}
                    aria-label={showQuickStartKey ? '隐藏密钥' : '显示密钥'}
                  >
                    {showQuickStartKey ? <EyeOff /> : <Eye />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
              <Button
                variant="primary"
                type="button"
                onClick={() => void handleQuickStartSetup()}
                disabled={quickStartBusy || (!quickStartApiKey.trim() && !activeQuickStartProvider.has_api_key)}
                className="shrink-0"
              >
                {quickStartBusy ? (
                  <Spinner className="size-3.5" aria-hidden="true" />
                ) : (
                  <Zap />
                )}
                <span>{quickStartBusy ? '正在验证并自动配置...' : '一键保存并启用 AI'}</span>
              </Button>
              {activeQuickStartGuide?.keyUrl && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => handleOpenBrowserUrl(activeQuickStartGuide.keyUrl)}
                  className="shrink-0"
                >
                  <ExternalLink />
                  <span>获取密钥</span>
                </Button>
              )}
            </div>

            {quickStartFeedback && (
              <Alert
                variant={quickStartFeedback.type === 'success' ? 'success' : 'danger'}
                size="sm"
              >
                {quickStartFeedback.type === 'success' ? <CheckCircle2 /> : <XCircle />}
                <AlertDescription>{quickStartFeedback.text}</AlertDescription>
              </Alert>
            )}
            </section>
          </Card>
        )}

        {quickStartFeedback?.type === 'success' && hasReadyLlm && (
          <Alert variant="success">
            <CheckCircle2 />
            <AlertDescription>{quickStartFeedback.text}</AlertDescription>
            <AlertClose onClick={() => setQuickStartFeedback(null)} />
          </Alert>
        )}

        {/* 第一层：默认能力模型分配（3 列严格等高对齐纯白卡片） */}
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3">
            <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              <Layers className="size-4 text-primary" />
              <span>默认模型</span>
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => void loadModelHub({ forceSyncBindings: false, syncEditorDraft: false })}
                disabled={hubLoading}
              >
                <RefreshCw className={cn(hubLoading && 'animate-spin')} />
                <span>{hubLoading ? '刷新中...' : '刷新状态'}</span>
              </Button>
            </div>
          </div>

          <div
            className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] items-stretch gap-4"
          >
            {renderBindingCard({
              cap: 'llm',
              title: CAPABILITY_META.llm.label,
              subtitle: '招标解读、目录、正文与合规审查',
              icon: <Cpu />,
              accentTone: 'primary',
              testLabel: '测试连接',
              providerId: llmBindDraft.provider_id,
              modelValue: llmBindDraft.model,
              middleExtra: canManageAgents ? (
                <div className="flex w-full items-center justify-end">
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => void handleSelectTab('agents')}
                    className="px-2 py-0 text-primary hover:not-disabled:text-primary"
                  >
                    <Bot />
                    <span>按智能体指定模型</span>
                    <ArrowRight />
                  </Button>
                </div>
              ) : null,
            })}

            {renderBindingCard({
              cap: 'embedding',
              title: `${CAPABILITY_META.embedding.label}（可选）`,
              subtitle: '企业知识库资料检索与匹配',
              icon: <Database />,
              accentTone: 'success',
              testLabel: '测试检索',
              providerId: embBindDraft.provider_id,
              modelValue: embBindDraft.model,
              middleExtra: canAccessKnowledge ? (
                <div className="flex w-full items-center justify-end">
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => navigate('/knowledge')}
                    className="px-2 py-0 text-primary hover:not-disabled:text-primary"
                  >
                    <BookOpen />
                    <span>前往知识库</span>
                    <ArrowRight />
                  </Button>
                </div>
              ) : null,
            })}

            {renderBindingCard({
              cap: 'image',
              title: `${CAPABILITY_META.image.label}（可选）`,
              subtitle: '正文章节 AI 配图',
              icon: <ImageIcon className="text-body" />,
              accentTone: 'neutral',
              testLabel: '测试配图',
              providerId: imgBindDraft.provider_id,
              modelValue: imgBindDraft.model,
              // 配图尺寸与去水印只在「运行参数设置」中维护，这里仅提供跳转
              middleExtra: (
                <div className="flex w-full items-center justify-end">
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => void handleSelectTab('preferences')}
                    className="px-2 py-0 text-primary hover:not-disabled:text-primary"
                  >
                    <SlidersHorizontal />
                    <span>配图尺寸与去水印</span>
                    <ArrowRight />
                  </Button>
                </div>
              ),
            })}
          </div>
        </section>

        {/* 第二层：模型供应商管理（左右分栏） */}
        <section ref={providerPoolSectionRef}>
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3">
            <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              <KeyRound className="size-4 text-primary" />
              <span>模型平台与密钥管理</span>
            </h3>
          </div>

          <div
            className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-[296px_minmax(0,1fr)] md:gap-5"
          >
            {/* 左侧：供应商列表 + 新增自定义供应商（移动端为顶部紧凑横向选择器） */}
            <Card size="sm" className="min-w-0 px-3.5 md:px-4.5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                  <span>平台列表</span>
                </span>
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={handleStartCreateProvider}
                >
                  <Plus />
                  <span>新增平台</span>
                </Button>
              </div>

              <div
                className="flex flex-row gap-2 max-md:overflow-x-auto max-md:pb-1 md:max-h-215 md:flex-col md:gap-1.5 md:overflow-y-auto"
              >
                {hubProviders.map((p) => {
                  const isSelected = !isCreatingProvider && p.id === selectedProviderId;
                  const isBoundLlm = hubBindings.llm.provider_id === p.id;
                  const isBoundEmb = hubBindings.embedding.provider_id === p.id;
                  const isBoundImg = hubBindings.image.provider_id === p.id;

                  return (
                    <Item
                      key={p.id}
                      variant="outline"
                      data-active={isSelected || undefined}
                      className={cn(
                        'flex-col flex-nowrap items-stretch gap-0 rounded-md px-2.5 py-2 md:gap-0 md:px-3 md:py-2.5',
                        'data-[active=true]:border-l-3 data-[active=true]:border-l-primary data-[active=true]:ring-0',
                        'max-md:max-w-57.5 max-md:min-w-49 max-md:shrink-0',
                        // 已停用的平台用灰底区分（不整体调低透明度，文字对比度不受影响）
                        !p.enabled && 'bg-muted/50',
                      )}
                    >
                      <div className="flex justify-between items-center gap-1.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <ProviderIcon providerId={p.id} isBuiltin={p.is_builtin} size={24} />
                          <ItemButton
                            aria-current={isSelected ? 'true' : undefined}
                            onClick={() => void handleSelectProviderInPool(p.id)}
                            className={cn('truncate text-sm font-semibold', isSelected ? 'text-primary-strong' : 'text-foreground')}
                          >
                            {p.name}
                          </ItemButton>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {!p.is_builtin && (
                            <Badge variant="neutral" className="h-4.75 text-2xs">
                              自定义
                            </Badge>
                          )}
                          {!p.enabled ? (
                            <Badge variant="danger" className="h-4.75 text-2xs">
                              停用
                            </Badge>
                          ) : p.configured ? (
                            <Badge variant="success" className="h-4.75 text-2xs">
                              已配置
                            </Badge>
                          ) : (
                            <Tooltip content="未配置密钥">
                              <span
                                className="block size-2 shrink-0 rounded-full bg-muted-foreground/70"
                                role="img"
                                aria-label="未配置密钥"
                              />
                            </Tooltip>
                          )}
                        </div>
                      </div>

                      <div
                        className="mt-2 flex flex-wrap gap-1 pl-0 md:pl-8"
                      >
                        {p.capabilities.map((cap) => {
                          const meta = CAPABILITY_META[cap];
                          const isDefaultBound =
                            (cap === 'llm' && isBoundLlm) ||
                            (cap === 'embedding' && isBoundEmb) ||
                            (cap === 'image' && isBoundImg);
                          return (
                            <Badge
                              variant={isDefaultBound ? 'primary' : 'neutral'}
                              size="sm"
                              key={cap}
                              className="px-2 py-0"
                            >
                              {meta.shortLabel}
                              {isDefaultBound ? ' · 默认' : ''}
                            </Badge>
                          );
                        })}
                      </div>
                    </Item>
                  );
                })}
                {hubProviders.length === 0 && (hubLoading || !hubError) && (
                  <Empty className="px-3 py-6 text-xs text-muted-foreground">
                    {hubLoading ? '正在加载平台...' : '暂无平台，可点击「新增平台」添加'}
                  </Empty>
                )}
              </div>
            </Card>

            {/* 右侧：当前选中供应商详情编辑区 / 新建自定义供应商 */}
            <Card className="min-w-0 px-4 md:px-5">
              {!isCreatingProvider && !selectedProvider ? (
                <Empty className="py-14 text-sm text-muted-foreground">
                  {hubLoading ? '正在加载平台...' : '请选择一个平台进行配置，或点击「新增平台」'}
                </Empty>
              ) : (
                <div className="flex flex-col gap-5">
                  {/* 顶部名称 + 启用开关 + 删除按钮 */}
                  <div
                    className="flex flex-wrap justify-between items-start gap-3 border-b border-b-border pb-3.5"
                  >
                    {/* 内置平台（只展示名称）时，「启用此平台」开关在手机上也留在标题行右侧；新建 / 自定义平台要编辑名称，输入区占满整行 */}
                    <div
                      className={cn(
                        'min-w-0 flex-1 md:min-w-55',
                        (isCreatingProvider || !selectedProvider?.is_builtin) && 'max-md:basis-full',
                      )}
                    >
                      {isCreatingProvider ? (
                        <div
                          className="grid grid-cols-1 items-start gap-3 md:grid-cols-[1.2fr_1fr]"
                        >
                          <div>
                            <label className="mb-1.5 block font-medium text-body text-xs">
                              自定义平台名称
                            </label>
                            <div className="flex items-center gap-2.5">
                              <ProviderIcon providerId="custom" isBuiltin={false} size={28} />
                              <Input
                                type="text"
                                value={providerDraft.name}
                                onChange={(e) => setProviderDraft((prev) => ({ ...prev, name: e.target.value }))}
                                placeholder="例如：OpenRouter / NewAPI / 公司中转站"
                                className="font-semibold"
                              />
                            </div>
                          </div>
                          <div>
                            <label className="mb-1.5 block font-medium text-body text-xs">
                              平台标识 ID（可选）
                            </label>
                            <Input
                              type="text"
                              value={providerDraft.id}
                              onChange={(e) =>
                                setProviderDraft((prev) => ({
                                  ...prev,
                                  id: e.target.value.toLowerCase().replace(/\s+/g, '-'),
                                }))
                              }
                              placeholder="留空自动生成，如 openrouter / corp-gw"
                              className="font-mono md:text-xs"
                            />
                            {customIdError ? (
                              <div className="mt-1 text-2xs text-destructive">
                                {customIdError}
                              </div>
                            ) : (
                              <div className="mt-1 text-2xs text-muted-foreground">
                                仅支持小写字母、数字、- 与 _，创建后不可修改
                              </div>
                            )}
                          </div>
                        </div>
                      ) : !selectedProvider?.is_builtin ? (
                        <div>
                          <div className="mb-1.5 flex items-center gap-2">
                            <label className="block font-medium text-body mb-0 text-xs">
                              平台名称
                            </label>
                            <Badge variant="neutral">自定义</Badge>
                          </div>
                          <div className="flex max-w-105 items-center gap-2.5">
                            <ProviderIcon
                              providerId={selectedProvider?.id || 'custom'}
                              isBuiltin={false}
                              size={28}
                            />
                            <Input
                              type="text"
                              value={providerDraft.name}
                              onChange={(e) => setProviderDraft((prev) => ({ ...prev, name: e.target.value }))}
                              placeholder="例如：公司自建中转站 / OpenRouter / NewAPI"
                              className="font-semibold"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-3">
                          <ProviderIcon providerId={selectedProvider.id} isBuiltin={true} size={32} />
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <h4 className="m-0 text-lg font-bold text-foreground">
                                {selectedProvider.name}
                              </h4>
                              {BUILTIN_PROVIDER_GUIDES[selectedProvider.id]?.keyUrl && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={() =>
                                    handleOpenBrowserUrl(BUILTIN_PROVIDER_GUIDES[selectedProvider.id].keyUrl)
                                  }
                                  className="h-5.5 px-1.5 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                                >
                                  <ExternalLink />
                                  <span>官网获取密钥</span>
                                </Button>
                              )}
                            </div>
                            {(!selectedProvider.enabled || !selectedProvider.configured) && (
                              <div className="mt-1 text-xs leading-normal text-muted-foreground">
                                {!selectedProvider.enabled
                                  ? '已停用，启用后才能在默认模型中选用'
                                  : BUILTIN_PROVIDER_GUIDES[selectedProvider.id]?.tagline ||
                                    (typeof selectedProvider.extra?.description === 'string' && selectedProvider.extra.description) ||
                                    '粘贴 API Key 并点击「保存并测试」即可启用'}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {/* 已有平台切换后立即生效（不随下方「保存」提交），因此用开关样式而非状态标签 */}
                      <div
                        className="inline-flex h-7.5 items-center gap-2 text-xs text-body"
                      >
                        <span>{providerTogglingEnabled ? '更新中...' : '启用此平台'}</span>
                        <Switch
                          checked={providerDraft.enabled}
                          aria-label="启用此平台"
                          disabled={providerTogglingEnabled}
                          onCheckedChange={(next) => void handleToggleProviderEnabled(next)}
                        />
                      </div>

                      {isCreatingProvider && (
                        <Button
                          variant="secondary"
                          size="sm"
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
                        >
                          取消新建
                        </Button>
                      )}

                      {!isCreatingProvider && selectedProvider && !selectedProvider.is_builtin && (
                        confirmDeleteProviderId === selectedProvider.id ? (
                          <div className="flex items-center gap-1.5">
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              onClick={() => void handleDeleteProvider(selectedProvider.id)}
                              disabled={providerDeleting}
                            >
                              {providerDeleting ? '删除中...' : '确认删除'}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => setConfirmDeleteProviderId('')}
                            >
                              取消
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="danger"
                            size="sm"
                            type="button"
                            onClick={() => setConfirmDeleteProviderId(selectedProvider.id)}
                          >
                            <Trash2 />
                            <span>删除</span>
                          </Button>
                        )
                      )}
                    </div>
                  </div>

                  {/* 5 个内置平台主路径仅展示 API Key 输入框；自定义平台展示名称/能力/接口地址 + API Key */}
                  {(() => {
                    const isBuiltinView = !isCreatingProvider && Boolean(selectedProvider?.is_builtin);

                    const renderApiKeyField = () => (
                      <div>
                        <label className="mb-1.5 block font-medium text-body text-xs">
                          API Key（平台密钥）
                        </label>
                        <InputGroup>
                          <InputGroupInput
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
                          />
                          <InputGroupAddon align="inline-end">
                            <Tooltip content={showProviderApiKey ? '隐藏密钥' : '显示密钥'}>
                              <InputGroupButton
                                size="icon-xs"
                                onClick={() => setShowProviderApiKey((prev) => !prev)}
                                aria-label={showProviderApiKey ? '隐藏密钥' : '显示密钥'}
                              >
                                {showProviderApiKey ? <EyeOff /> : <Eye />}
                              </InputGroupButton>
                            </Tooltip>
                          </InputGroupAddon>
                        </InputGroup>

                        {/* API Key 下方操作栏：已保存密钥状态由占位文案说明，这里只放清空/撤销 */}
                        {!isCreatingProvider && selectedProvider?.has_api_key && !providerDraft.clear_api_key ? (
                          <div className="mt-1.5 flex min-h-5.5 items-center">
                            <Button
                              variant="link"
                              size="sm"
                              type="button"
                              onClick={() =>
                                setProviderDraft((prev) => ({ ...prev, api_key: '', clear_api_key: true }))
                              }
                              className="text-destructive max-md:min-h-9 pointer-coarse:min-h-9 hover:not-disabled:text-destructive-strong"
                            >
                              清空密钥
                            </Button>
                          </div>
                        ) : providerDraft.clear_api_key ? (
                          <div
                            className="mt-1.5 flex min-h-5.5 items-center gap-2"
                          >
                            <Badge variant="warning">保存后将清空已保存密钥</Badge>
                            <Button
                              variant="link"
                              size="sm"
                              type="button"
                              onClick={() => setProviderDraft((prev) => ({ ...prev, clear_api_key: false }))}
                              className="max-md:min-h-9 pointer-coarse:min-h-9"
                            >
                              撤销
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    );

                    const renderApiBaseField = () => (
                      <div>
                        <label className="mb-1.5 block font-medium text-body text-xs">
                          接口地址（Base URL）
                        </label>
                        <Input
                          type="text"
                          value={providerDraft.api_base}
                          onChange={(e) => setProviderDraft((prev) => ({ ...prev, api_base: e.target.value }))}
                          placeholder={urlGuide.placeholder || activeLlmProtoInfo.default_base}
                        />
                        <div
                          className="mt-1.5 text-2xs leading-normal text-muted-foreground"
                        >
                          {urlGuide.hint}
                        </div>
                        {urlGuide.warning && (
                          <div
                            className="mt-1.5 flex items-center justify-between gap-2 rounded-sm border border-warning-border bg-warning-soft px-2.5 py-1.5 text-2xs text-warning-strong"
                          >
                            <span>{urlGuide.warning}</span>
                            {urlGuide.suggestedFix && (
                              <Button
                                variant="link"
                                size="sm"
                                type="button"
                                onClick={() =>
                                  setProviderDraft((prev) => ({ ...prev, api_base: urlGuide.suggestedFix || prev.api_base }))
                                }
                                className="text-2xs font-semibold max-md:min-h-9 pointer-coarse:min-h-9"
                              >
                                自动修正
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    );

                    const renderCapabilitiesCheckboxes = () => (
                      <div>
                        <label className="mb-1.5 block font-medium text-body text-xs">
                          支持的能力
                        </label>
                        <div className="flex flex-wrap gap-2.5">
                          {(['llm', 'embedding', 'image'] as ModelCapability[]).map((cap) => {
                            const checked = providerDraft.capabilities.includes(cap);
                            const meta = CAPABILITY_META[cap];
                            return (
                              <Label
                                className={cn(
                                  'h-9 cursor-pointer gap-2 rounded-md border px-3 text-xs transition-colors md:h-7.5',
                                  checked
                                    ? 'border-primary-border bg-primary-soft font-semibold text-primary-strong'
                                    : 'border-input bg-card font-medium text-body',
                                )}
                                key={cap}
                              >
                                <Checkbox
                                  checked={checked}
                                  onCheckedChange={() => handleToggleProviderCapability(cap)}
                                />
                                {meta.label}
                              </Label>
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
                              className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-[1fr_1fr]"
                            >
                              {renderApiBaseField()}
                              {renderApiKeyField()}
                            </div>
                          </>
                        )}

                        {/* 主操作按钮行：内置平台主打「保存并测试」，自定义平台主打「保存/创建」+「测试连接」 */}
                        <div className="flex flex-col gap-2.5">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <Button
                              variant={isCreatingProvider || isProviderEditorDirty() ? 'primary' : 'secondary'}
                              type="button"
                              onClick={() =>
                                void handleSaveProvider({
                                  testAfterSave: isBuiltinView && !providerDraft.clear_api_key,
                                })
                              }
                              disabled={providerSaving || providerTesting || Boolean(customIdError)}
                            >
                              {providerSaving || (isBuiltinView && providerTesting) ? (
                                <Spinner className="size-3.5" aria-hidden="true" />
                              ) : (
                                <Save />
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
                            </Button>

                            {(!isBuiltinView || !providerDraft.clear_api_key) && (
                              <Button
                                variant="secondary"
                                type="button"
                                onClick={() => void handleTestProviderConnection()}
                                disabled={providerTesting || providerSaving}
                              >
                                {providerTesting ? (
                                  <Spinner className="size-3.5" aria-hidden="true" />
                                ) : (
                                  <Zap />
                                )}
                                <span>{providerTesting ? '测试中...' : '仅测试连接'}</span>
                              </Button>
                            )}

                            {providerFeedback && (
                              <Alert
                                variant={providerFeedback.type === 'success' ? 'success' : 'danger'}
                                size="sm"
                                className="min-w-0 flex-1 max-md:basis-full md:min-w-55"
                              >
                                {providerFeedback.type === 'success' ? <CheckCircle2 /> : <XCircle />}
                                <AlertDescription>{providerFeedback.text}</AlertDescription>
                              </Alert>
                            )}
                          </div>

                          {providerTestFeedback && (
                            <Alert
                              variant={providerTestFeedback.success ? 'success' : 'danger'}
                              size="sm"
                            >
                              {providerTestFeedback.success ? <CheckCircle2 /> : <XCircle />}
                              <AlertDescription>{providerTestFeedback.message}</AlertDescription>
                              {typeof providerTestFeedback.latencyMs === 'number' && (
                                <Badge
                                  variant={providerTestFeedback.success ? 'success' : 'danger'}
                                  className="col-start-3 row-start-1 ml-2.5 font-mono"
                                >
                                  {providerTestFeedback.latencyMs} ms
                                </Badge>
                              )}
                            </Alert>
                          )}
                        </div>

                        {/* 高级接口设置：内置平台默认全部折叠（含接口地址、支持能力、接口协议、自定义请求头） */}
                        <Collapsible
                          className="rounded-md border bg-muted/50 px-3 py-0.5 md:py-2.5"
                          key={`adv-proto-${isCreatingProvider ? 'new' : selectedProvider?.id || 'none'}`}
                          defaultOpen={!isBuiltinView && (activeHeaderCount > 0 || providerDraft.llm_protocol !== 'openai')}
                        >
                          <CollapsibleTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              className="h-auto w-full flex-wrap justify-start min-h-5 gap-1.5 py-0 text-xs font-semibold whitespace-normal text-muted-foreground px-0 hover:not-disabled:bg-transparent"
                            >
                              <SlidersHorizontal className="text-primary" />
                              <span>高级接口设置</span>
                              {activeHeaderCount > 0 && (
                                <Badge variant="primary" className="h-4.75 text-2xs">
                                  自定义请求头 {activeHeaderCount} 项
                                </Badge>
                              )}
                            </Button>
                          </CollapsibleTrigger>

                          <CollapsibleContent className="mt-1.5 mb-2 flex flex-col gap-3 md:mt-3 md:mb-0">
                            {isBuiltinView && (
                              <>
                                {renderApiBaseField()}
                                {renderCapabilitiesCheckboxes()}
                              </>
                            )}

                            {(providerDraft.capabilities.includes('llm') || providerDraft.capabilities.includes('image')) && (
                              <div
                                className={cn(
                                  'grid grid-cols-1 gap-3',
                                  providerDraft.capabilities.includes('llm') &&
                                    providerDraft.capabilities.includes('image') &&
                                    'md:grid-cols-2',
                                )}
                              >
                                {providerDraft.capabilities.includes('llm') && (
                                  <div>
                                    <label htmlFor="provider-llm-protocol" className="mb-1.5 block font-medium text-body text-xs">
                                      对话接口协议
                                    </label>
                                    <Select
                                      value={providerDraft.llm_protocol}
                                      onValueChange={(value) =>
                                        setProviderDraft((prev) => ({
                                          ...prev,
                                          llm_protocol: normalizeLlmProtocol(value),
                                        }))
                                      }
                                    >
                                      <SelectTrigger id="provider-llm-protocol" size="sm" className="bg-card">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {llmProtocols.map((proto) => (
                                          <SelectItem key={proto.id} value={proto.id}>
                                            {proto.name}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </div>
                                )}

                                {providerDraft.capabilities.includes('image') && (
                                  <div>
                                    <label htmlFor="provider-image-protocol" className="mb-1.5 block font-medium text-body text-xs">
                                      配图接口协议
                                    </label>
                                    <Select
                                      value={providerDraft.image_protocol || 'openai_image'}
                                      onValueChange={(value) =>
                                        setProviderDraft((prev) => ({
                                          ...prev,
                                          image_protocol: value,
                                        }))
                                      }
                                    >
                                      <SelectTrigger id="provider-image-protocol" size="sm" className="bg-card">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {imageProtocols.map((proto) => (
                                          <SelectItem key={proto.id} value={proto.id}>
                                            {proto.name}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </div>
                                )}
                              </div>
                            )}

                            <Collapsible
                              open={customHeadersExpanded}
                              onOpenChange={setCustomHeadersExpanded}
                              className="border-t border-t-border pt-2.5"
                            >
                              <div
                                className="flex justify-between items-center gap-2"
                              >
                                <CollapsibleTrigger asChild>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    className="-ml-1.5 font-semibold px-1.5 text-foreground"
                                  >
                                    {customHeadersExpanded ? <ChevronDown /> : <ChevronRight />}
                                    <span>自定义请求头</span>
                                  </Button>
                                </CollapsibleTrigger>

                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={handleAddCustomHeaderRow}
                                  className="h-6 px-2 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                                >
                                  <Plus />
                                  <span>添加请求头</span>
                                </Button>
                              </div>

                              <CollapsibleContent className="mt-2 flex flex-col gap-2">
                                  {providerDraft.custom_headers.length === 0 ? (
                                    <div className="text-xs text-muted-foreground">
                                      暂未添加，仅代理或中转站要求附加额外鉴权头时才需填写。
                                    </div>
                                  ) : (
                                    providerDraft.custom_headers.map((entry) => (
                                      <div
                                        key={entry.id}
                                        className="grid grid-cols-[minmax(0,1fr)] items-center gap-2 max-md:rounded-sm max-md:border max-md:bg-card max-md:p-2 md:grid-cols-[1fr_1.4fr_auto]"
                                      >
                                        <Input
                                          size="sm"
                                          type="text"
                                          value={entry.key}
                                          onChange={(e) => handleUpdateCustomHeaderRow(entry.id, 'key', e.target.value)}
                                          placeholder="请求头名称，如 X-Title"
                                          className="font-mono"
                                        />
                                        <Input
                                          size="sm"
                                          type="text"
                                          value={entry.value}
                                          onChange={(e) => handleUpdateCustomHeaderRow(entry.id, 'value', e.target.value)}
                                          placeholder="请求头内容"
                                          className="font-mono"
                                        />
                                        <Tooltip content="移除该请求头" wrapperClassName="max-md:justify-self-end">
                                          <Button
                                            variant="ghost"
                                            size="icon-sm"
                                            type="button"
                                            onClick={() => handleRemoveCustomHeaderRow(entry.id)}
                                            aria-label="移除该请求头"
                                            className="size-7 text-destructive hover:not-disabled:text-destructive"
                                          >
                                            <Trash2 />
                                          </Button>
                                        </Tooltip>
                                      </div>
                                    ))
                                  )}
                              </CollapsibleContent>
                            </Collapsible>
                          </CollapsibleContent>
                        </Collapsible>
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
                      className="flex flex-col gap-3 border-t border-t-border pt-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
                        <div className="min-w-0 flex-[1_1_240px]">
                          <div className="text-base font-semibold text-foreground">
                            可用模型
                          </div>
                          {/* 展开后分类按钮上已有各类数量，这里只在折叠时显示摘要 */}
                          {!isModelsPanelOpen && (
                            <div className="text-xs text-muted-foreground mt-0.5">
                              对话 {llmCount} · 检索 {embCount} · 配图 {imgCount}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="soft"
                            size="sm"
                            type="button"
                            onClick={() => {
                              setShowProviderModelsPanel(true);
                              void handleFetchProviderModels();
                            }}
                            disabled={fetchingProviderModels}
                          >
                            <RefreshCw
                              className={cn(fetchingProviderModels && 'animate-spin')}
                            />
                            <span>{fetchingProviderModels ? '拉取并分类中...' : '拉取并分类模型'}</span>
                          </Button>
                          {!isCreatingProvider && totalProviderModels > 0 && (
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => setShowProviderModelsPanel((prev) => !prev)}
                              aria-expanded={isModelsPanelOpen}
                            >
                              {isModelsPanelOpen ? <ChevronUp /> : <ChevronDown />}
                              <span>{isModelsPanelOpen ? '收起' : '展开拉取或增删模型'}</span>
                            </Button>
                          )}
                        </div>
                      </div>

                      {providerFetchFeedback && (
                        <Alert
                          variant={providerFetchFeedback.type === 'success' ? 'success' : 'danger'}
                          size="sm"
                        >
                          <AlertDescription>{providerFetchFeedback.text}</AlertDescription>
                        </Alert>
                      )}

                      {isModelsPanelOpen && (
                        <>
                      {/* 分类子标签页 + 筛选框 */}
                      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
                        <Tabs
                          value={providerModelTab}
                          onValueChange={(next) => {
                            setProviderModelTab(next as ModelCapability);
                            setProviderModelFilter('');
                          }}
                          className="max-w-full"
                        >
                          <TabsList aria-label="模型能力分类">
                            {(['llm', 'embedding', 'image'] as ModelCapability[]).map((cap) => (
                              <TabsTrigger key={cap} value={cap}>
                                <span>{CAPABILITY_META[cap].shortLabel}</span>
                                <TabsCount>{(currentProviderModels[cap] || []).length}</TabsCount>
                              </TabsTrigger>
                            ))}
                          </TabsList>
                        </Tabs>

                        <InputGroup size="sm" className="min-w-0 flex-[1_1_100%] md:w-auto md:min-w-45 md:flex-[0_1_240px]">
                          <InputGroupAddon>
                            <Search />
                          </InputGroupAddon>
                          <InputGroupInput
                            type="text"
                            value={providerModelFilter}
                            onChange={(e) => setProviderModelFilter(e.target.value)}
                            placeholder={`筛选${CAPABILITY_META[providerModelTab].shortLabel}模型...`}
                          />
                          {providerModelFilter && (
                            <InputGroupAddon align="inline-end">
                              <Tooltip content="清空筛选">
                                <InputGroupButton
                                  size="icon-xs"
                                  onClick={() => setProviderModelFilter('')}
                                  aria-label="清空筛选"
                                >
                                  <X />
                                </InputGroupButton>
                              </Tooltip>
                            </InputGroupAddon>
                          )}
                        </InputGroup>
                      </div>

                      {/* 手动添加自定义模型 ID 到当前分类 */}
                      <div className="flex gap-2 max-md:flex-wrap">
                        <Input
                          size="sm"
                          type="text"
                          value={newCustomModelInput}
                          onChange={(e) => setNewCustomModelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleAddManualModelToProvider();
                            }
                          }}
                          placeholder={`手动添加自定义模型 ID 到「${CAPABILITY_META[providerModelTab].shortLabel}」分类`}
                          className="min-w-40 flex-1 md:min-w-0"
                        />
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void handleAddManualModelToProvider()}
                          disabled={mutatingModelList || !newCustomModelInput.trim()}
                        >
                          <Plus />
                          <span>添加模型</span>
                        </Button>
                      </div>

                      {/* 模型列表 */}
                      {filteredProviderCategoryModels.length > 0 ? (
                        <div
                          className="flex max-h-62.5 flex-col gap-1 overflow-y-auto rounded-md border bg-muted/50 p-1.5"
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
                                className={cn(
                                  'flex justify-between items-center gap-2 rounded-sm border bg-card px-2.5 py-1.5',
                                  isCurrentDefault ? 'border-primary-border' : 'border-border',
                                )}
                                key={modelId}
                              >
                                <code
                                  className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
                                  title={modelId}
                                >
                                  {modelId}
                                </code>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  {!isCreatingProvider && (
                                    isCurrentDefault ? (
                                      <Badge variant="primary">
                                        <Check /> 当前默认
                                      </Badge>
                                    ) : (
                                      <Button
                                        variant="secondary"
                                        size="sm"
                                        type="button"
                                        onClick={() => void handleQuickBindModel(providerModelTab, modelId)}
                                        disabled={Boolean(quickBindingKey)}
                                        className="h-6.5 px-2 py-0"
                                      >
                                        <Star />
                                        <span>{isBindingThis ? '设置中...' : '设为默认'}</span>
                                      </Button>
                                    )
                                  )}
                                  <Tooltip content="从列表移除">
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      type="button"
                                      aria-label={`从列表移除 ${modelId}`}
                                      onClick={() => void handleRemoveModelFromProvider(providerModelTab, modelId)}
                                      disabled={mutatingModelList}
                                      className="size-6.5"
                                    >
                                      <X />
                                    </Button>
                                  </Tooltip>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <Empty className="rounded-md border border-dashed border-input bg-muted/50 px-3 py-6 text-xs text-muted-foreground">
                          {providerCategoryModels.length === 0
                            ? `暂无${CAPABILITY_META[providerModelTab].shortLabel}模型，可拉取或手动添加`
                            : `未找到包含「${providerModelFilter}」的${CAPABILITY_META[providerModelTab].shortLabel}模型`}
                        </Empty>
                      )}
                        </>
                      )}
                    </div>
                    );
                  })()}
                </div>
              )}
            </Card>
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
            { id: 'llm', label: CAPABILITY_META.llm.label, count: llmModelsCount },
            { id: 'embedding', label: CAPABILITY_META.embedding.label, count: embModelsCount },
            { id: 'image', label: CAPABILITY_META.image.label, count: imgModelsCount },
          ];

          return (
            <Card asChild className="gap-4 px-4 md:px-5">
            <section>
              {usageError && (
                <Alert variant="danger">
                  <AlertCircle />
                  <AlertDescription>{usageError}</AlertDescription>
                  <AlertAction>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void refreshTokenUsage()}
                      disabled={usageLoading}
                    >
                      重试
                    </Button>
                  </AlertAction>
                </Alert>
              )}

              {/* 顶部标题与操作栏 */}
              <SectionHeader
                icon={<BarChart3 />}
                title="模型调用与用量统计"
                actions={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void refreshTokenUsage()}
                      disabled={usageLoading}
                    >
                      {usageLoading ? (
                        <Spinner className="size-3.5" aria-hidden="true" />
                      ) : (
                        <RefreshCw />
                      )}
                      <span>刷新统计</span>
                    </Button>
                    {canManageLlm && (confirmResetUsage ? (
                      <div className="inline-flex items-center gap-1.5">
                        <Button
                          variant="danger"
                          size="sm"
                          type="button"
                          onClick={() => void handleResetTokenUsage()}
                          disabled={usageResetting}
                        >
                          {usageResetting ? (
                            <Spinner className="size-3.5" aria-hidden="true" />
                          ) : (
                            <Trash2 />
                          )}
                          <span>确认清空</span>
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setConfirmResetUsage(false)}
                          disabled={usageResetting}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <Tooltip content="当前无统计数据可清空" disabled={totalCalls !== 0}>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setConfirmResetUsage(true)}
                          disabled={usageResetting || totalCalls === 0}
                        >
                          <Trash2 />
                          <span>清空统计</span>
                        </Button>
                      </Tooltip>
                    ))}
                  </>
                }
                meta={
                  tokenUsage ? (
                    <>
                      <span
                        className="rounded-full border bg-muted/50 px-2 py-0.5 text-2xs text-muted-foreground tabular-nums"
                      >
                        累计调用 {totalCalls.toLocaleString()} 次
                      </span>
                      {tokenUsage.since_at && (
                        <span
                          className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums"
                        >
                          <Clock className="size-3" />
                          统计起始：{formatUsageTime(tokenUsage.since_at)}
                        </span>
                      )}
                    </>
                  ) : undefined
                }
              />

              {/* 尚未拿到统计数据时区分加载中与加载失败，不把它们显示成全 0 */}
              {!tokenUsage ? (
                usageLoading ? (
                  <div className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Spinner className="size-3.5" aria-hidden="true" /> 正在加载用量统计...
                  </div>
                ) : null
              ) : (
              <>
              {/* 第一层：三大能力分类卡片（大语言 / 向量 / AI 生图） */}
              <div
                className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-3"
              >
                {/* 卡片 1：大语言模型 (LLM) */}
                <div
                  className={cn(
                    'flex flex-col gap-2.5 rounded-md border border-t-3 bg-muted/50 px-4 py-3.5',
                    CAPABILITY_CLASS.llm.border,
                    CAPABILITY_CLASS.llm.borderTop,
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn('inline-flex items-center gap-1.5 text-sm font-semibold', CAPABILITY_CLASS.llm.text)}
                    >
                      <Bot className="size-4" />
                      <span>{CAPABILITY_META.llm.label}</span>
                    </span>
                  </div>

                  <div>
                    <div
                      className="text-2xl leading-tight font-bold text-foreground tabular-nums"
                    >
                      {llmStats.total_tokens.toLocaleString()}{' '}
                      <span className="text-xs font-medium text-muted-foreground">
                        Tokens
                      </span>
                    </div>
                    {llmWanHint && (
                      <div className="mt-0.5 text-2xs text-muted-foreground">
                        {llmWanHint}
                      </div>
                    )}
                  </div>

                  <div
                    className="grid grid-cols-1 gap-x-3 gap-y-1.5 border-t border-t-border pt-2 text-xs tabular-nums md:grid-cols-[1fr_1fr]"
                  >
                    <div>
                      <div className="text-2xs text-muted-foreground">调用次数</div>
                      <div className="font-semibold text-foreground">
                        {llmStats.requests.toLocaleString()} 次
                        {llmStats.stream_requests > 0 && (
                          <span className="text-2xs font-normal text-muted-foreground">
                            {' '}（流式 {llmStats.stream_requests.toLocaleString()} 次）
                          </span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">平均耗时</div>
                      <div className="font-semibold text-foreground">
                        {formatAvgLatency(llmStats.avg_latency_ms, '次')}
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">输入 (Prompt)</div>
                      <div className="font-semibold text-foreground">
                        {llmStats.prompt_tokens.toLocaleString()} Tokens
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">输出 (Completion)</div>
                      <div className="font-semibold text-foreground">
                        {llmStats.completion_tokens.toLocaleString()} Tokens
                      </div>
                    </div>
                  </div>
                  {llmStats.estimated_requests > 0 && (
                    <div className="text-2xs text-muted-foreground">
                      注：其中 {llmStats.estimated_requests} 次接口未返回原生 usage，已按文本长度估算
                    </div>
                  )}
                </div>

                {/* 卡片 2：向量模型 (Embedding) */}
                <div
                  className={cn(
                    'flex flex-col gap-2.5 rounded-md border border-t-3 bg-muted/50 px-4 py-3.5',
                    CAPABILITY_CLASS.embedding.border,
                    CAPABILITY_CLASS.embedding.borderTop,
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn('inline-flex items-center gap-1.5 text-sm font-semibold', CAPABILITY_CLASS.embedding.text)}
                    >
                      <Database className="size-4" />
                      <span>{CAPABILITY_META.embedding.label}</span>
                    </span>
                  </div>

                  <div>
                    <div
                      className="text-2xl leading-tight font-bold text-foreground tabular-nums"
                    >
                      {embStats.total_tokens.toLocaleString()}{' '}
                      <span className="text-xs font-medium text-muted-foreground">
                        Tokens
                      </span>
                    </div>
                    {embWanHint && (
                      <div className="mt-0.5 text-2xs text-muted-foreground">
                        {embWanHint}
                      </div>
                    )}
                  </div>

                  <div
                    className="grid grid-cols-1 gap-x-3 gap-y-1.5 border-t border-t-border pt-2 text-xs tabular-nums md:grid-cols-[1fr_1fr]"
                  >
                    <div>
                      <div className="text-2xs text-muted-foreground">请求批次</div>
                      <div className="font-semibold text-foreground">
                        {embStats.requests.toLocaleString()} 次
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">向量化文本</div>
                      <div className="font-semibold text-foreground">
                        {embStats.input_texts.toLocaleString()} 段
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">向量维度</div>
                      <div className="font-semibold text-foreground">
                        {embDims.length > 0 ? embDims.map((d) => `${d} 维`).join(' / ') : '—'}
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">平均耗时</div>
                      <div className="font-semibold text-foreground">
                        {formatAvgLatency(embStats.avg_latency_ms, '次')}
                      </div>
                    </div>
                  </div>
                  {embStats.estimated_requests > 0 && (
                    <div className="text-2xs text-muted-foreground">
                      注：其中 {embStats.estimated_requests} 批接口未返回原生 usage，已按文本长度估算
                    </div>
                  )}
                </div>

                {/* 卡片 3：AI 生图模型 (文生图) */}
                <div
                  className={cn(
                    'flex flex-col gap-2.5 rounded-md border border-t-3 bg-muted/50 px-4 py-3.5',
                    CAPABILITY_CLASS.image.border,
                    CAPABILITY_CLASS.image.borderTop,
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn('inline-flex items-center gap-1.5 text-sm font-semibold', CAPABILITY_CLASS.image.text)}
                    >
                      <ImageIcon className="size-4" />
                      <span>{CAPABILITY_META.image.label}</span>
                    </span>
                  </div>

                  <div>
                    <div
                      className="text-2xl leading-tight font-bold text-foreground tabular-nums"
                    >
                      {imgStats.images_generated.toLocaleString()}{' '}
                      <span className="text-xs font-medium text-muted-foreground">
                        张
                      </span>
                    </div>
                    {imgStats.total_tokens > 0 && (
                      <div className="mt-0.5 text-2xs text-muted-foreground">
                        附带图像 Token：{imgStats.total_tokens.toLocaleString()} Tokens
                      </div>
                    )}
                  </div>

                  <div
                    className="grid grid-cols-1 gap-x-3 gap-y-1.5 border-t border-t-border pt-2 text-xs tabular-nums md:grid-cols-[1fr_1fr]"
                  >
                    <div>
                      <div className="text-2xs text-muted-foreground">配图调用</div>
                      <div className="font-semibold text-foreground">
                        {imgStats.requests.toLocaleString()} 次
                      </div>
                    </div>
                    <div>
                      <div className="text-2xs text-muted-foreground">平均耗时</div>
                      <div className="font-semibold text-foreground">
                        {formatAvgLatency(imgStats.avg_latency_ms, '张')}
                      </div>
                    </div>
                    <div className="col-span-full">
                      <div className="text-2xs text-muted-foreground">生成尺寸分布</div>
                      <div
                        className={cn('font-medium break-words', imgSizesText ? 'text-foreground' : 'text-muted-foreground')}
                      >
                        {imgSizesText || '暂无配图记录'}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* 第二层：按具体模型与平台明细 */}
              <div className="flex flex-col gap-2.5">
                <div
                  className="flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="text-sm font-semibold text-foreground">
                    按模型与平台明细
                  </div>
                  <ToggleGroup
                    type="single"
                    variant="segmented"
                    rovingFocus={false}
                    aria-label="按模型类型筛选"
                    value={usageCapabilityFilter}
                    onValueChange={(next) => {
                      // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                      if (next) setUsageCapabilityFilter(next as 'all' | ModelCapability);
                    }}
                  >
                    {usageCapTabs.map((tab) => (
                      <ToggleGroupItem key={tab.id} value={tab.id}>
                        <span>{tab.label}</span>
                        <TabsCount>{tab.count}</TabsCount>
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </div>

                {filteredModels.length > 0 ? (
                  <Table className="text-xs tabular-nums">
                    <TableHeader>
                      <TableRow>
                        <TableHead className="px-3 py-2.5 md:px-3 md:py-2.5">模型名称 / 平台</TableHead>
                        <TableHead className={USAGE_TH}>类型</TableHead>
                        <TableHead className={cn(USAGE_TH, 'text-right')}>调用次数</TableHead>
                        <TableHead className={cn(USAGE_TH, 'text-right')}>输入 / 处理量</TableHead>
                        <TableHead className={cn(USAGE_TH, 'text-right')}>输出 / 产出量</TableHead>
                        <TableHead className={cn(USAGE_TH, 'text-right')}>累计总量</TableHead>
                        <TableHead className={cn(USAGE_TH, 'text-right')}>平均耗时</TableHead>
                        <TableHead className="px-3 py-2.5 text-right md:px-3 md:py-2.5">最近调用</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                        {filteredModels.map((item) => {
                          const meta = CAPABILITY_META[item.capability] || CAPABILITY_META.llm;
                          const capClass = CAPABILITY_CLASS[item.capability] || CAPABILITY_CLASS.llm;
                          const sizeSummary = item.capability === 'image' ? formatImageSizeSummary(item.sizes) : '';
                          const wanHint =
                            item.capability !== 'image' ? formatTokenWanHint(item.total_tokens) : null;
                          return (
                            <TableRow key={item.key}>
                              <TableCell className="min-w-55 px-3 py-2.5 md:px-3 md:py-2.5">
                                <div className="flex items-center gap-2">
                                  <ProviderIcon providerId={item.provider_id} size={20} />
                                  <div className="min-w-0">
                                    <div className="font-mono font-semibold break-all text-foreground">
                                      {item.model}
                                    </div>
                                    <div className="text-2xs text-muted-foreground">
                                      {item.provider_name || item.provider_id}
                                      {item.protocol ? ` · ${item.protocol}` : ''}
                                    </div>
                                  </div>
                                </div>
                              </TableCell>
                              <TableCell className={cn(USAGE_TD, 'whitespace-nowrap')}>
                                <span
                                  className={cn('inline-block rounded-full border px-2 py-0.5 text-2xs font-semibold', capClass.pill)}
                                >
                                  {meta.label}
                                </span>
                              </TableCell>
                              <TableCell className={cn(USAGE_TD, 'text-right whitespace-nowrap')}>
                                <div className="font-semibold text-foreground">
                                  {item.requests.toLocaleString()} 次
                                </div>
                                {item.capability === 'llm' && item.stream_requests > 0 && (
                                  <div className="text-2xs text-muted-foreground">
                                    流式 {item.stream_requests.toLocaleString()} 次
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className={cn(USAGE_TD, 'text-right whitespace-nowrap')}>
                                {item.capability === 'llm' && (
                                  <span>{item.prompt_tokens.toLocaleString()} Tokens</span>
                                )}
                                {item.capability === 'embedding' && (
                                  <div>
                                    <div>{item.input_texts.toLocaleString()} 段</div>
                                    {item.dimension > 0 && (
                                      <div className="text-2xs text-muted-foreground">
                                        {item.dimension} 维
                                      </div>
                                    )}
                                  </div>
                                )}
                                {item.capability === 'image' && (
                                  <span className="text-muted-foreground">—</span>
                                )}
                              </TableCell>
                              <TableCell className={cn(USAGE_TD, 'text-right whitespace-nowrap')}>
                                {item.capability === 'llm' && (
                                  <span>{item.completion_tokens.toLocaleString()} Tokens</span>
                                )}
                                {item.capability === 'embedding' && (
                                  <span className="text-muted-foreground">—</span>
                                )}
                                {item.capability === 'image' && (
                                  <div
                                    className="ml-auto max-w-45 text-2xs whitespace-normal text-muted-foreground"
                                  >
                                    {sizeSummary || '—'}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className={cn(USAGE_TD, 'text-right whitespace-nowrap')}>
                                {item.capability === 'image' ? (
                                  <div>
                                    <div className={cn('font-bold', capClass.text)}>
                                      {item.images_generated.toLocaleString()} 张
                                    </div>
                                    {item.total_tokens > 0 && (
                                      <div className="text-2xs text-muted-foreground">
                                        {item.total_tokens.toLocaleString()} Tokens
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <div>
                                    <div className={cn('font-bold', capClass.text)}>
                                      {item.total_tokens.toLocaleString()} Tokens
                                    </div>
                                    {wanHint && (
                                      <div className="text-2xs text-muted-foreground">
                                        {wanHint}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className={cn(USAGE_TD, 'text-right whitespace-nowrap')}>
                                {formatAvgLatency(item.avg_latency_ms, item.capability === 'image' ? '张' : '次')}
                              </TableCell>
                              <TableCell
                                className="px-3 py-2.5 text-right whitespace-nowrap text-muted-foreground md:px-3 md:py-2.5"
                              >
                                {formatUsageTime(item.last_used_at, true)}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                    </TableBody>
                  </Table>
                ) : (
                  <Empty className="rounded-md border border-dashed border-input bg-muted/50 px-3.5 py-6 text-xs text-muted-foreground">
                    {allModels.length === 0 ? '暂无模型调用记录' : '当前筛选类型下暂无调用记录'}
                  </Empty>
                )}
              </div>

              {/* 第三层：可折叠最近调用流水 */}
              {recentCalls.length > 0 && (
                <Collapsible className="border-t border-t-border pt-3">
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="-ml-1.5 font-semibold px-1.5 [&[data-state=open]>svg]:rotate-90"
                    >
                      <ChevronRight className="transition-transform" />
                      <span>最近调用流水（保留最近 {recentCalls.length} 条）</span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <Table className="text-2xs tabular-nums" containerClassName="mt-2.5 max-h-65 overflow-y-auto">
                      <TableHeader>
                        <TableRow>
                          <TableHead className={RECENT_CALL_EDGE_CELL}>时间</TableHead>
                          <TableHead className={RECENT_CALL_CELL}>类型</TableHead>
                          <TableHead className={RECENT_CALL_CELL}>平台 / 模型</TableHead>
                          <TableHead className={RECENT_CALL_CELL}>用量明细</TableHead>
                          <TableHead className={cn(RECENT_CALL_EDGE_CELL, 'text-right')}>耗时</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {recentCalls.map((call, idx) => {
                          const meta = CAPABILITY_META[call.capability] || CAPABILITY_META.llm;
                          const capClass = CAPABILITY_CLASS[call.capability] || CAPABILITY_CLASS.llm;
                          return (
                            <TableRow key={`${call.timestamp}-${call.model}-${idx}`}>
                              <TableCell className={cn(RECENT_CALL_EDGE_CELL, 'whitespace-nowrap text-muted-foreground')}>
                                {formatUsageTime(call.timestamp, true)}
                              </TableCell>
                              <TableCell className={cn(RECENT_CALL_CELL, 'whitespace-nowrap')}>
                                <span
                                  className={cn('rounded-full px-1.5 py-0.5 text-2xs font-semibold', capClass.pill)}
                                >
                                  {meta.shortLabel}
                                </span>
                              </TableCell>
                              <TableCell className={RECENT_CALL_CELL}>
                                <span className="text-muted-foreground">
                                  {call.provider_name || call.provider_id}
                                </span>
                                <span className="mx-1 my-0 text-muted-foreground">/</span>
                                <span className="font-mono text-foreground">
                                  {call.model}
                                </span>
                              </TableCell>
                              <TableCell className={cn(RECENT_CALL_CELL, 'text-foreground')}>
                                {call.capability === 'llm' && (
                                  <span>
                                    输入 {call.prompt_tokens.toLocaleString()} + 输出{' '}
                                    {call.completion_tokens.toLocaleString()} ={' '}
                                    <strong>{call.total_tokens.toLocaleString()} Tokens</strong>
                                    {call.is_stream && (
                                      <span className="ml-1.5 text-2xs text-primary">
                                        [流式]
                                      </span>
                                    )}
                                    {call.estimated && (
                                      <span className="ml-1.5 text-2xs text-muted-foreground">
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
                                      <span className="text-muted-foreground"> · {call.dimension} 维</span>
                                    )}
                                    {call.estimated && (
                                      <span className="ml-1.5 text-2xs text-muted-foreground">
                                        [估算]
                                      </span>
                                    )}
                                  </span>
                                )}
                                {call.capability === 'image' && (
                                  <span>
                                    生成 <strong>{call.images_generated.toLocaleString()} 张</strong>
                                    {call.image_size && (
                                      <span className="text-muted-foreground"> · {call.image_size}</span>
                                    )}
                                    {call.total_tokens > 0 && (
                                      <span className="text-muted-foreground">
                                        {' '}· {call.total_tokens.toLocaleString()} Tokens
                                      </span>
                                    )}
                                  </span>
                                )}
                              </TableCell>
                              <TableCell
                                className={cn(RECENT_CALL_EDGE_CELL, 'text-right whitespace-nowrap text-muted-foreground')}
                              >
                                {formatCallDuration(call.latency_ms)}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </CollapsibleContent>
                </Collapsible>
              )}
              </>
              )}
            </section>
            </Card>
          );
  };

  // 用户管理 / 权限管理两个页签共用：列表加载失败（带重试）与操作结果提示
  const renderRbacNotices = () => (
    <>
      {rbacLoadError && !rbacLoading && (
        <Alert variant="danger">
          <AlertCircle />
          <AlertDescription>{rbacLoadError}</AlertDescription>
          <AlertAction>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void loadRbacData()}
            >
              重试
            </Button>
          </AlertAction>
        </Alert>
      )}

      {rbacMessage && (
        <Alert variant={rbacMessage.type === 'success' ? 'success' : 'danger'}>
          <AlertDescription>{rbacMessage.text}</AlertDescription>
          <AlertClose onClick={() => setRbacMessage(null)} />
        </Alert>
      )}
    </>
  );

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
    const canInitRoles = rbacRoles.length === 0 && !rbacLoading && !rbacLoadError;

    return (
      <div className="flex flex-col gap-5">
        {renderRbacNotices()}

        <div
          className="grid grid-cols-1 items-start gap-3.5 md:grid-cols-[280px_minmax(0,1fr)] md:gap-5"
        >
          <Card size="sm" className="min-w-0 px-3.5 data-[size=sm]:gap-2.5 md:px-4.5">
            <h4 className="inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              <span>角色</span>
            </h4>
            <div
              className="flex flex-row gap-2 max-md:overflow-x-auto max-md:pb-1 md:flex-col"
            >
              {rbacRoles.map((role) => {
                const isSelected = selectedRoleId === role.id;
                const isRoleAdmin = String(role.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN;
                const roleMemberCount = rbacUsers.filter((u) =>
                  (u.roles || []).some((r) => r.id === role.id),
                ).length;
                const roleLabel = role.display_name || getRoleDisplayLabel(role.name);
                return (
                  <Item
                    key={role.id}
                    variant="outline"
                    data-active={isSelected || undefined}
                    className={cn(
                      'flex-col flex-nowrap items-stretch gap-0 rounded-md px-3 py-2.5 md:gap-0 md:px-3 md:py-3',
                      'data-[active=true]:border-l-3 data-[active=true]:border-l-primary data-[active=true]:ring-0',
                      'max-md:max-w-60 max-md:min-w-50 max-md:shrink-0',
                    )}
                  >
                    <div
                      className={cn('flex items-center justify-between gap-1.5 text-sm font-semibold', isSelected ? 'text-primary-strong' : 'text-foreground')}
                    >
                      <ItemButton
                        aria-current={isSelected ? 'true' : undefined}
                        onClick={() => setSelectedRoleId(role.id)}
                        className="inline-flex items-center gap-1.5"
                      >
                        <Shield className={cn('size-3.5', isSelected ? 'text-primary' : 'text-muted-foreground')} />
                        <span>{roleLabel}</span>
                      </ItemButton>
                      <Badge variant="neutral" className="h-4.75 text-2xs">
                        {roleMemberCount} 人
                      </Badge>
                    </div>
                    <div className="mt-1.5 text-2xs text-muted-foreground">
                      {isRoleAdmin ? '拥有全部系统权限' : `已开启 ${(role.permissions || []).length} 项权限`}
                    </div>
                  </Item>
                );
              })}
              {rbacRoles.length === 0 && rbacLoading && (
                <Empty className="w-full px-3 py-6 text-sm text-muted-foreground">
                  正在加载角色...
                </Empty>
              )}
              {/* 仅在加载成功且确实没有角色时才提供初始化入口 */}
              {canInitRoles && (
                <Empty className="w-full gap-2.5 px-3 py-6 text-muted-foreground">
                  <div className="text-sm">暂无角色</div>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void handleInitRbac()}
                    disabled={rbacIniting}
                  >
                    {rbacIniting ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
                    <span>{rbacIniting ? '初始化中...' : '初始化默认角色'}</span>
                  </Button>
                </Empty>
              )}
            </div>
          </Card>

          {rbacRoles.length > 0 && (
          <Card className="min-w-0 px-4 md:px-5">
            {selectedRole ? (
              <div className="flex flex-col gap-5">
                <div
                  className="flex flex-wrap justify-between items-start gap-3 border-b border-b-border pb-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <h3 className="m-0 text-lg font-bold text-foreground">
                      {selectedRoleDisplayName}
                    </h3>
                    <p className="mx-0 mt-1.5 mb-0 text-sm leading-normal text-muted-foreground">
                      {selectedRoleDescription}
                    </p>
                  </div>
                </div>

                {isAdminSelected ? (
                  <Alert variant="info">
                    <Shield />
                    <AlertDescription>管理员固定拥有全部权限，不可调整</AlertDescription>
                  </Alert>
                ) : (
                  <Alert variant="info">
                    <Shield />
                    <AlertDescription>勾选或取消立即生效</AlertDescription>
                  </Alert>
                )}

                <div>
                  <h4 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground mb-2.5">
                    权限范围配置
                  </h4>
                  <div
                    className="overflow-hidden rounded-md border"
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
                        const isCategoryOpen = expandedCategories.has(category);
                        return (
                          <div key={category}>
                            {/* 折叠头：展开 / 收起按钮的点击区域撑满整行，「全选本组」与它并列（叠在上面），不嵌套 */}
                            <div
                              className={cn(
                                'relative flex cursor-pointer items-center justify-between gap-2.5 border-b border-b-border px-3 py-2.5 text-sm font-semibold text-foreground max-md:flex-wrap',
                                'has-[[data-slot=category-toggle]:focus-visible]:outline-2 has-[[data-slot=category-toggle]:focus-visible]:outline-solid has-[[data-slot=category-toggle]:focus-visible]:-outline-offset-2 has-[[data-slot=category-toggle]:focus-visible]:outline-ring',
                                isAdminCategory ? 'bg-primary-soft' : 'bg-muted/50',
                              )}
                            >
                              <Button
                                type="button"
                                variant="ghost"
                                data-slot="category-toggle"
                                aria-expanded={isCategoryOpen}
                                onClick={() => toggleCategory(category)}
                                className="h-auto min-w-0 shrink justify-start gap-2 rounded-none p-0 text-left text-sm font-semibold whitespace-normal text-foreground after:absolute after:inset-0 hover:not-disabled:bg-transparent hover:not-disabled:text-foreground focus-visible:outline-none"
                              >
                                {isCategoryOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                                <span className="min-w-0">
                                  <span className="block">{catMeta.label}</span>
                                  {catMeta.description && (
                                    <span
                                      className={cn(
                                        'mt-0.5 block text-2xs font-normal',
                                        // 管理类分组头是主色浅底，次要文字取 body 档才达到 4.5:1
                                        isAdminCategory ? 'text-body' : 'text-muted-foreground',
                                      )}
                                    >
                                      {catMeta.description}
                                    </span>
                                  )}
                                </span>
                              </Button>
                              <div className="flex shrink-0 items-center gap-2">
                                {!isAdminSelected && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    disabled={permMutationBusy}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleToggleCategoryPermissions(selectedRole.id, perms, allSelected);
                                    }}
                                    className="relative h-6 px-2 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                                  >
                                    {allSelected ? '取消全选' : '全选本组'}
                                  </Button>
                                )}
                                <Badge variant={assignedCount > 0 ? 'primary' : 'neutral'}>
                                  {assignedCount}/{perms.length}
                                </Badge>
                              </div>
                            </div>
                            {isCategoryOpen && (
                              <div
                                className="grid grid-cols-1 gap-x-4 gap-y-2 border-b border-b-border bg-card px-3 py-2.5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] md:pr-3.5 md:pl-6 md:pt-2.5 md:pb-3"
                              >
                                {perms.map((perm) => {
                                  const checked = isAdminSelected || selectedRolePermissionIds.has(perm.id);
                                  const adminMeta = ADMIN_PERMISSION_META[perm.code as AdminPermissionCode];
                                  const descText = perm.description || adminMeta?.description || '';
                                  return (
                                    <Tooltip key={perm.id} content={perm.code} display="block">
                                    <label
                                      className={cn(
                                        'flex h-full items-start gap-2 rounded-sm border px-2.5 py-2 text-sm text-body',
                                        checked ? 'border-primary-border bg-primary-soft/50' : 'border-border bg-card',
                                        isAdminSelected ? 'opacity-85 cursor-default' : 'opacity-100 cursor-pointer',
                                      )}
                                    >
                                      <Checkbox
                                        className="mt-0.5"
                                        checked={checked}
                                        disabled={isAdminSelected || permMutationBusy}
                                        onCheckedChange={() => {
                                          if (!isAdminSelected && !permMutationBusy) {
                                            void handleTogglePermission(
                                              selectedRole.id,
                                              perm.id,
                                              checked,
                                            );
                                          }
                                        }}
                                      />
                                      <div className="min-w-0 flex-1">
                                        <div className="font-medium text-foreground">
                                          {perm.name}
                                        </div>
                                        {descText && (
                                          <div className="mt-0.5 text-2xs leading-normal text-muted-foreground">
                                            {descText}
                                          </div>
                                        )}
                                      </div>
                                    </label>
                                    </Tooltip>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    {Object.keys(permissionsByCategory).length === 0 && (rbacLoading || !rbacLoadError) && (
                      <Empty className="p-5 text-sm text-muted-foreground">
                        {rbacLoading ? '正在加载权限...' : '暂无权限数据'}
                      </Empty>
                    )}
                  </div>
                </div>

                <div>
                  <div
                    className="mb-2.5 flex flex-wrap items-center justify-between gap-2.5"
                  >
                    <h4 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                      <Users className="size-3.5 text-primary" />
                      <span>当前属于「{selectedRoleDisplayName}」的成员</span>
                    </h4>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => void handleSelectTab('users')}
                      className="text-primary hover:not-disabled:text-primary"
                    >
                      <span>前往用户管理调整角色</span>
                      <ArrowRight />
                    </Button>
                  </div>
                  {selectedRoleUsers.length > 0 ? (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>姓名</TableHead>
                          <TableHead>邮箱</TableHead>
                          <TableHead className="w-25 text-right">状态</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {selectedRoleUsers.map((user) => (
                          <TableRow key={user.id}>
                            <TableCell className="font-medium text-foreground">{user.name}</TableCell>
                            <TableCell className="text-muted-foreground">{user.email}</TableCell>
                            <TableCell className="text-right">
                              <Badge variant={user.is_active !== false ? 'success' : 'danger'}>
                                {user.is_active !== false ? '启用' : '已停用'}
                              </Badge>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : (
                    <Empty className="rounded-md border border-dashed border-input bg-muted/50 p-5 text-sm text-muted-foreground">
                      暂无该角色成员
                    </Empty>
                  )}
                </div>
              </div>
            ) : (
              <Empty className="gap-2.5 py-14 text-muted-foreground">
                <Shield className="size-9 text-muted-foreground/50" />
                <div className="text-base font-medium">请选择一个角色查看详情</div>
              </Empty>
            )}
          </Card>
          )}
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
          className="mb-1.5 flex items-center justify-between gap-2"
        >
          <label className="block text-sm font-medium text-body mb-0">
            账号角色
          </label>
          {lockSelfAdmin && <span className="text-xs text-muted-foreground">当前登录管理员不可降级为普通成员</span>}
        </div>
        {userDialogRoles.length > 0 ? (
          <RadioGroup
            name={radioGroupName}
            value={selectedRoleIdVal}
            onValueChange={(roleId) => onSelect(roleId)}
            aria-label="账号角色"
            className="grid-cols-1 gap-2 md:grid-cols-2"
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
                <Tooltip
                  key={role.id}
                  content="不能将当前登录的管理员账号降级为普通成员"
                  disabled={!isDisabledOption}
                  display="block"
                >
                <label
                  className={cn(
                    'flex h-full items-start gap-2.5 rounded-md border-[1.5px] px-3 py-2.5 transition-colors',
                    checked ? 'border-primary bg-primary-soft/50' : 'border-border bg-card',
                    isDisabledOption ? 'opacity-55 cursor-not-allowed' : 'opacity-100 cursor-pointer',
                  )}
                >
                  <RadioGroupItem
                    className="mt-0.5"
                    value={role.id}
                    disabled={isDisabledOption}
                  />
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn('block text-sm leading-snug font-semibold', checked ? 'text-primary-strong' : 'text-foreground')}
                    >
                      {roleLabel}
                    </span>
                    <span
                      className="mt-1 block text-2xs leading-normal text-muted-foreground"
                    >
                      {shortDesc}
                    </span>
                  </span>
                </label>
                </Tooltip>
              );
            })}
          </RadioGroup>
        ) : (
          <div
            className="flex items-center justify-between gap-2 rounded-md border border-dashed border-input bg-muted/50 p-3 text-xs text-muted-foreground"
          >
            <span>暂无可选角色</span>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => {
                resetCreateUserDialog();
                closeEditUserDialog();
                void handleSelectTab('rbac');
              }}
              className="px-1.5 py-0 text-primary hover:not-disabled:text-primary"
            >
              前往权限管理
            </Button>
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
    const editingHasPlaceholderEmail = isFeishuPlaceholderEmail(
      rbacUsers.find((u) => u.id === editingUserId)?.email,
    );

    // 一名用户的各项信息与操作（桌面表格与手机卡片共用）
    const renderUserParts = (user: (typeof filteredUsers)[number]) => {
      const isActive = user.is_active !== false;
      const isSelf = currentUser?.id === user.id;
      const hasFeishu = (user.auth_providers || []).includes('feishu');
      const isPlaceholderEmail = isFeishuPlaceholderEmail(user.email);
      const isBusy = userActionBusyId === user.id;
      const roles = user.roles || [];
      const isUserAdmin =
        roles.some((r) => String(r.name || '').toLowerCase() === SYSTEM_ROLES.ADMIN) ||
        String(user.role || '').toLowerCase() === SYSTEM_ROLES.ADMIN;
      return {
        isActive,
        name: (
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <span>{user.name}</span>
            {isSelf && (
              <Badge variant="neutral" className="text-2xs">
                当前账号
              </Badge>
            )}
          </div>
        ),
        email: (
          <>
            {isPlaceholderEmail ? (
              <Tooltip content={user.email}>
                <span>飞书账号（未同步邮箱）</span>
              </Tooltip>
            ) : (
              user.email
            )}
          </>
        ),
        login: (
          <div className="flex flex-wrap gap-1">
            {hasFeishu && (
              <Tooltip content={user.feishu_tenant_key ? `企业标识: ${user.feishu_tenant_key}` : '飞书 OAuth2 登录'}>
                <Badge variant="primary" className="text-primary-strong">
                  飞书
                </Badge>
              </Tooltip>
            )}
            {user.has_password && (
              <Badge variant="neutral">本地密码</Badge>
            )}
            {!hasFeishu && !user.has_password && (
              <Badge variant="neutral">未设凭证</Badge>
            )}
          </div>
        ),
        status: (
          <Badge variant={isActive ? 'success' : 'danger'}>
            {isActive ? '启用' : '已停用'}
          </Badge>
        ),
        role: <Badge variant={isUserAdmin ? 'primary' : 'neutral'}>{isUserAdmin ? '管理员' : '普通成员'}</Badge>,
        actions: (
          <div className="inline-flex flex-nowrap justify-end gap-1.5">
            <Button
                variant="secondary"
                size="sm"
              type="button"
              disabled={isBusy}
              onClick={() => {
                setEditingUserId(user.id);
                setEditUserName(user.name);
                // 飞书占位邮箱不展示给用户，留空保存时沿用原值
                setEditUserEmail(isPlaceholderEmail ? '' : user.email);
                setEditUserPassword('');
                setShowEditUserPassword(false);
                setConfirmUnbindFeishuId('');
                setUserDialogError('');
                setUserDialogNotice('');
                setEditUserRoleIds(resolveSingleRoleIdsForUser(user));
              }}
            >
              编辑
            </Button>
            <Tooltip content="不能停用当前登录账号" disabled={!isSelf}>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={isBusy || isSelf}
                onClick={() => void handleToggleUserActive(user)}
              >
                {isActive ? '停用' : '启用'}
              </Button>
            </Tooltip>
            {deleteConfirmId === user.id ? (
              <>
                <Button
                    variant="danger"
                    size="sm"
                  type="button"
                  disabled={isBusy}
                  onClick={() => handleDeleteUser(user.id)}
                >
                  {isBusy ? '删除中...' : '确认删除'}
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                  type="button"
                  disabled={isBusy}
                  onClick={() => setDeleteConfirmId('')}
                >
                  取消
                </Button>
              </>
            ) : (
              <Tooltip content="不能删除当前登录账号" disabled={!isSelf}>
                <Button
                  variant="danger"
                  size="sm"
                  type="button"
                  disabled={isBusy || isSelf}
                  onClick={() => setDeleteConfirmId(user.id)}
                >
                  删除
                </Button>
              </Tooltip>
            )}
          </div>
        ),
      };
    };

    return (
      <div className="flex flex-col gap-5">
        {renderRbacNotices()}

        <Card asChild className="gap-3.5 px-4 md:px-5">
        <section>
          <SectionHeader
            icon={<Users />}
            title="用户管理"
            titleExtra={
              rbacUsers.length > 0 ? (
                <TabsCount>
                  {keyword ? `${filteredUsers.length} / ${rbacUsers.length}` : rbacUsers.length}
                </TabsCount>
              ) : undefined
            }
            actionsClassName="max-md:w-full"
            actions={
            <>
              {rbacUsers.length > 0 && (
                <InputGroup size="sm" className="w-full max-w-full md:w-55">
                  <InputGroupAddon>
                    <Search />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="text"
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                    placeholder="按姓名、邮箱或角色筛选..."
                  />
                  {userSearch && (
                    <InputGroupAddon align="inline-end">
                      <Tooltip content="清空搜索">
                        <InputGroupButton
                          size="icon-xs"
                          onClick={() => setUserSearch('')}
                          aria-label="清空用户搜索"
                        >
                          <X />
                        </InputGroupButton>
                      </Tooltip>
                    </InputGroupAddon>
                  )}
                </InputGroup>
              )}
              <Button
                variant="primary"
                size="sm"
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
              >
                <UserPlus />
                <span>新建用户</span>
              </Button>
            </>
            }
          />

          {rbacUsers.length === 0 ? (
            rbacLoading || !rbacLoadError ? (
              <Empty className="py-10 text-sm text-muted-foreground">
                {rbacLoading ? '正在加载用户...' : '暂无用户数据'}
              </Empty>
            ) : null
          ) : filteredUsers.length === 0 ? (
            <Empty className="py-8 text-sm text-muted-foreground">
              未找到匹配「{userSearch}」的用户
            </Empty>
          ) : (
            isMobile ? (
              // 手机端每名用户一张卡片：姓名与状态一行，账号与登录方式、角色各一行，操作（带文字）整组靠右
              <ItemGroup>
                {filteredUsers.map((user) => {
                  const parts = renderUserParts(user);
                  return (
                    <Item
                      key={user.id}
                      variant="outline"
                      size="sm"
                      // 已停用的用户用灰底区分（不整体调低透明度，文字对比度不受影响）
                      className={cn('gap-y-2', !parts.isActive && 'bg-muted/50')}
                    >
                      <div className="flex min-w-0 basis-full items-center justify-between gap-2 font-medium text-foreground">
                        {parts.name}
                        {parts.status}
                      </div>
                      <div className="min-w-0 basis-full text-xs break-all text-muted-foreground">{parts.email}</div>
                      <div className="flex basis-full flex-wrap items-center gap-1">
                        {parts.role}
                        {parts.login}
                      </div>
                      <ItemActions className="basis-full justify-end border-t border-muted pt-2">{parts.actions}</ItemActions>
                    </Item>
                  );
                })}
              </ItemGroup>
            ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>姓名</TableHead>
                  <TableHead>邮箱 / 账号标识</TableHead>
                  <TableHead>登录方式</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>角色</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredUsers.map((user) => {
                  const parts = renderUserParts(user);
                  return (
                    <TableRow className={cn(!parts.isActive && '[&>td]:bg-muted/50')} key={user.id}>
                      <TableCell className="font-medium text-foreground">{parts.name}</TableCell>
                      <TableCell className="text-muted-foreground">{parts.email}</TableCell>
                      <TableCell>{parts.login}</TableCell>
                      <TableCell>{parts.status}</TableCell>
                      <TableCell>{parts.role}</TableCell>
                      <TableCell className="text-right">{parts.actions}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            )
          )}
        </section>
        </Card>

        <Dialog
          open={showCreateUserDialog}
          onOpenChange={(next) => {
            if (!next) void requestCloseCreateUserDialog();
          }}
        >
          <DialogContent size="sm" dismissible={!userSaving} closeLabel="关闭新建用户弹窗">
            <DialogHeader>
              <DialogTitle>新建用户</DialogTitle>
            </DialogHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!userSaving) void handleCreateUser();
              }}
              className="flex min-h-0 flex-1 flex-col"
            >
              <DialogBody className="flex flex-col gap-3.5">
              {userDialogError && (
                <Alert variant="danger" size="sm">
                  <AlertCircle />
                  <AlertDescription>{userDialogError}</AlertDescription>
                </Alert>
              )}
              <div className="flex flex-col gap-3">
                <div>
                  <label htmlFor="create-user-name" className="mb-1.5 block text-sm font-medium text-body">姓名</label>
                  <Input
                    id="create-user-name"
                    type="text"
                    value={newUserName}
                    onChange={(e) => {
                      setNewUserName(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    placeholder="请输入成员姓名"
                  />
                </div>
                <div>
                  <label htmlFor="create-user-email" className="mb-1.5 block text-sm font-medium text-body">邮箱</label>
                  <Input
                    id="create-user-email"
                    type="email"
                    value={newUserEmail}
                    onChange={(e) => {
                      setNewUserEmail(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    placeholder="user@company.com"
                  />
                </div>
                <div>
                  <label htmlFor="create-user-password" className="mb-1.5 block text-sm font-medium text-body">密码（至少 8 位）</label>
                  <InputGroup>
                    <InputGroupInput
                      id="create-user-password"
                      type={showNewUserPassword ? 'text' : 'password'}
                      value={newUserPassword}
                      onChange={(e) => {
                        setNewUserPassword(e.target.value);
                        if (userDialogError) setUserDialogError('');
                      }}
                      placeholder="请设置不少于 8 位的登录密码"
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        onClick={() => setShowNewUserPassword((prev) => !prev)}
                        aria-label={showNewUserPassword ? '隐藏密码' : '显示密码'}
                      >
                        {showNewUserPassword ? <EyeOff /> : <Eye />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </div>
                {renderRoleSelector(
                  newUserRoleIds,
                  (roleId) => setNewUserRoleIds([roleId]),
                  'create-user-role',
                )}
              </div>
              </DialogBody>
              <DialogFooter>
                <Button
                  variant="secondary"
                  type="button"
                  onClick={() => void requestCloseCreateUserDialog()}
                  disabled={userSaving}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  disabled={userSaving || !newUserName.trim() || !newUserEmail.trim() || !newUserPassword}
                >
                  {userSaving ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
                  <span>{userSaving ? '创建中...' : '创建用户'}</span>
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        <Dialog
          open={Boolean(editingUserId)}
          onOpenChange={(next) => {
            if (!next) closeEditUserDialog();
          }}
        >
          <DialogContent size="sm" dismissible={!userSaving} closeLabel="关闭编辑用户弹窗">
            <DialogHeader>
              <DialogTitle>编辑用户</DialogTitle>
            </DialogHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!userSaving) void handleUpdateUser();
              }}
              className="flex min-h-0 flex-1 flex-col"
            >
              <DialogBody className="flex flex-col gap-3.5">
              {userDialogError && (
                <Alert variant="danger" size="sm">
                  <AlertCircle />
                  <AlertDescription>{userDialogError}</AlertDescription>
                </Alert>
              )}
              {userDialogNotice && (
                <Alert variant="success" size="sm">
                  <CheckCircle2 />
                  <AlertDescription>{userDialogNotice}</AlertDescription>
                </Alert>
              )}
              <div className="flex flex-col gap-3">
                <div>
                  <label htmlFor="edit-user-name" className="mb-1.5 block text-sm font-medium text-body">姓名</label>
                  <Input
                    id="edit-user-name"
                    type="text"
                    value={editUserName}
                    onChange={(e) => {
                      setEditUserName(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                  />
                </div>
                <div>
                  <label htmlFor="edit-user-email" className="mb-1.5 block text-sm font-medium text-body">邮箱</label>
                  <Input
                    id="edit-user-email"
                    type="email"
                    value={editUserEmail}
                    onChange={(e) => {
                      setEditUserEmail(e.target.value);
                      if (userDialogError) setUserDialogError('');
                    }}
                    placeholder={editingHasPlaceholderEmail ? '飞书账号未同步邮箱，可留空' : undefined}
                  />
                </div>
                <div>
                  <label htmlFor="edit-user-password" className="mb-1.5 block text-sm font-medium text-body">重置本地密码（可选，至少 8 位）</label>
                  <InputGroup>
                    <InputGroupInput
                      id="edit-user-password"
                      type={showEditUserPassword ? 'text' : 'password'}
                      value={editUserPassword}
                      onChange={(e) => {
                        setEditUserPassword(e.target.value);
                        if (userDialogError) setUserDialogError('');
                      }}
                      placeholder="留空则保持原有密码不变"
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        onClick={() => setShowEditUserPassword((prev) => !prev)}
                        aria-label={showEditUserPassword ? '隐藏密码' : '显示密码'}
                      >
                        {showEditUserPassword ? <EyeOff /> : <Eye />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </div>
                {(() => {
                  const target = rbacUsers.find((u) => u.id === editingUserId);
                  const hasFeishu = Boolean(target?.auth_providers?.includes('feishu'));
                  if (!target || !hasFeishu) return null;
                  const confirmingUnbind = confirmUnbindFeishuId === target.id;
                  return (
                    <div
                      className={cn(
                        'flex flex-col gap-2 rounded-md border px-3 py-2.5',
                        confirmingUnbind ? 'border-warning-border bg-warning-soft' : 'border-border bg-muted/50',
                      )}
                    >
                      <div
                        className="flex flex-wrap items-center justify-between gap-2.5"
                      >
                        <div className="min-w-0 flex-[1_1_240px] text-xs text-muted-foreground">
                          已绑定飞书身份{target.feishu_tenant_key ? `（企业 ${target.feishu_tenant_key}）` : ''}
                        </div>
                        {!confirmingUnbind ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            disabled={userActionBusyId === target.id}
                            onClick={() => setConfirmUnbindFeishuId(target.id)}
                          >
                            解绑飞书
                          </Button>
                        ) : (
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              disabled={userActionBusyId === target.id}
                              onClick={() => void handleUnbindFeishu(target)}
                            >
                              {userActionBusyId === target.id ? '解绑中...' : '确认解绑'}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              disabled={userActionBusyId === target.id}
                              onClick={() => setConfirmUnbindFeishuId('')}
                            >
                              取消
                            </Button>
                          </div>
                        )}
                      </div>
                      {confirmingUnbind && (
                        <div className="text-2xs leading-normal text-warning-strong">
                          解绑后该用户的飞书登录将被强制下线，确定继续吗？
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
              </DialogBody>
              <DialogFooter>
                <Button
                  variant="secondary"
                  type="button"
                  onClick={closeEditUserDialog}
                  disabled={userSaving}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  disabled={
                    userSaving || !editUserName.trim() || (!editUserEmail.trim() && !editingHasPlaceholderEmail)
                  }
                >
                  {userSaving ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
                  <span>{userSaving ? '保存中...' : '保存修改'}</span>
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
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

    const statusBadge = ((): { tone: Tone; text: string } => {
      if (isLocalStarting) {
        return { tone: 'warning', text: '本地服务启动中...' };
      }
      if (connHealthChecking && !connHealth) {
        return { tone: 'neutral', text: '检测连接中...' };
      }
      if (connHealth) {
        if (connHealth.db_ready) {
          return { tone: 'success', text: `已连接 · ${effectiveDbLabel}` };
        }
        return { tone: 'warning', text: `数据库未就绪 · ${effectiveDbLabel}` };
      }
      return { tone: 'danger', text: '未连接' };
    })();
    const isCustomLocalNetwork = Boolean(
      (connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0') || connDraftAllowLan,
    );

    return (
      <div
        className="grid grid-cols-1 items-start gap-5 md:grid-cols-[repeat(auto-fit,minmax(min(100%,360px),1fr))]"
      >
        <Card asChild className="min-w-0 gap-0 px-4 md:px-5">
        <section>
          <div className="mb-4">
            <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              <Server className="size-4 text-primary" />
              <span>服务连接模式切换</span>
            </h3>
            <p className="text-xs text-muted-foreground mt-1">
              单人使用选本地模式，多人协作可切至远程服务端
            </p>
          </div>

          <div
            className="mb-4 grid grid-cols-1 gap-2.5 md:grid-cols-[1fr_1fr]"
          >
            <Button
              variant="secondary"
              className={cn(
                CONN_MODE_OPTION_CLASS,
                connDraftMode === 'local'
                  ? 'border-[1.5px] border-primary bg-primary-soft/50 hover:not-disabled:border-primary hover:not-disabled:bg-primary-soft/50'
                  : 'border-border',
              )}
              type="button"
              onClick={() => {
                setConnDraftMode('local');
                setConnTestResult(null);
                setConnFeedback(null);
              }}
            >
              <div
                className="flex items-center justify-between gap-1.5 text-sm font-semibold text-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Laptop
                    className={cn('size-4', connDraftMode === 'local' ? 'text-primary' : 'text-muted-foreground')}
                  />
                  本地单机模式
                </span>
              </div>
              <div className="mt-1.5 text-xs text-muted-foreground">
                数据存在本电脑 · 打开即用无需登录
              </div>
            </Button>

            <Button
              variant="secondary"
              className={cn(
                CONN_MODE_OPTION_CLASS,
                connDraftMode === 'remote'
                  ? 'border-[1.5px] border-primary bg-primary-soft/50 hover:not-disabled:border-primary hover:not-disabled:bg-primary-soft/50'
                  : 'border-border',
              )}
              type="button"
              onClick={() => {
                setConnDraftMode('remote');
                setConnTestResult(null);
                setConnFeedback(null);
              }}
            >
              <div
                className="flex items-center justify-between gap-1.5 text-sm font-semibold text-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Server
                    className={cn('size-4', connDraftMode === 'remote' ? 'text-primary' : 'text-muted-foreground')}
                  />
                  远程团队服务器
                </span>
              </div>
              <div className="mt-1.5 text-xs text-muted-foreground">
                共享项目数据 · 账号登录与角色权限
              </div>
            </Button>
          </div>

          {connDraftMode === 'local' ? (
            <Collapsible
              className="mb-4 rounded-lg border bg-muted/50 px-3.5 py-0.5 md:py-2.5"
              open={connAdvancedOpen ?? isCustomLocalNetwork}
              onOpenChange={setConnAdvancedOpen}
            >
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className="h-auto w-full flex-wrap justify-start min-h-5 gap-2 py-0 text-xs font-semibold whitespace-normal text-muted-foreground px-0 hover:not-disabled:bg-transparent"
                >
                  <SlidersHorizontal className="text-primary" />
                  <span>高级网络设置（自定义端口与局域网共享）</span>
                  <Badge variant="neutral" className="h-4.75 text-2xs tabular-nums">
                    端口 {connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0' ? connDraftLocalPort.trim() : activeListenPort} · {connDraftAllowLan ? '允许局域网同事访问' : '仅本电脑使用'}
                  </Badge>
                </Button>
              </CollapsibleTrigger>

              <CollapsibleContent className="mt-1.5 mb-2.5 flex flex-col gap-3 md:mt-3 md:mb-0">
                <div>
                  <label htmlFor="conn-local-port" className="mb-1.5 block text-sm font-medium text-body">本地服务端口</label>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Input
                      id="conn-local-port"
                      type="number"
                      min={0}
                      max={65535}
                      value={connDraftLocalPort}
                      onChange={(e) => setConnDraftLocalPort(e.target.value)}
                      placeholder="自动随机"
                      className="w-33"
                    />
                    <span className="text-xs text-muted-foreground">
                      {connDraftLocalPort.trim() && connDraftLocalPort.trim() !== '0'
                        ? '修改后点击「保存并生效」重启本地服务'
                        : '留空自动分配空闲端口'}
                    </span>
                  </div>
                </div>

                <div
                  className={cn('flex flex-col gap-2.5 rounded-lg px-3.5 py-3', connDraftAllowLan ? 'border border-primary-border bg-primary-soft/50' : 'border bg-card')}
                >
                  <div
                    className="flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div
                        className="inline-flex items-center gap-1.5 text-sm font-semibold text-foreground"
                      >
                        <Globe className={cn('size-3.5', connDraftAllowLan ? 'text-primary' : 'text-muted-foreground')} />
                        <span>允许同一局域网同事在浏览器访问</span>
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        {connDraftAllowLan
                          ? '保存后同一局域网同事可通过「浏览器访问地址」中的局域网网址访问'
                          : '仅本电脑使用，局域网内其他设备无法访问'}
                      </div>
                    </div>
                    <Switch
                      checked={connDraftAllowLan}
                      aria-label="允许同一局域网同事在浏览器访问"
                      onCheckedChange={() => {
                        setConnDraftAllowLan((prev) => !prev);
                        setConnFeedback(null);
                      }}
                    />
                  </div>

                  {connDraftAllowLan && (
                    <Alert
                      variant="warning"
                      size="sm"
                    >
                      <AlertCircle />
                      <AlertDescription>
                        单机模式默认免登录，开启后同一局域网内的其他设备可直接访问本电脑上的标书数据；请仅在可信办公网络开启，并确认系统防火墙已放行对应端口（如需固定访问网址，可在上方填写固定端口号）。
                      </AlertDescription>
                    </Alert>
                  )}
                </div>
              </CollapsibleContent>
            </Collapsible>
          ) : (
            <div className="mb-4">
              <label htmlFor="conn-remote-url" className="mb-1.5 block text-sm font-medium text-body">远程服务器地址</label>
              <Input
                id="conn-remote-url"
                type="text"
                value={connDraftRemoteUrl}
                onChange={(e) => setConnDraftRemoteUrl(e.target.value)}
                placeholder="http://192.168.1.100:8000"
              />
              <div className="mt-1.5 text-xs break-all text-muted-foreground">
                {normalizedRemotePreview
                  ? `连接地址预览：${normalizedRemotePreview}`
                  : '可输入 http://IP:端口 或团队域名，保存时系统自动补全接口路径'}
              </div>
            </div>
          )}

          {connTestResult && (
            <Alert
              variant={connTestResult.ok ? 'success' : connTestResult.degraded ? 'warning' : 'danger'}
              size="sm" className="mb-3.5"
            >
              {connTestResult.ok ? <CheckCircle2 /> : <AlertCircle />}
              <AlertDescription>
                {connTestResult.message}
                {connTestResult.dbType ? ` · 数据库: ${connTestResult.dbType}` : ''}
                {typeof connTestResult.authRequired === 'boolean'
                  ? ` · ${connTestResult.authRequired ? '需账号登录' : '免登录'}`
                  : ''}
                {connTestResult.latencyMs !== undefined ? ` · ${connTestResult.latencyMs}ms` : ''}
              </AlertDescription>
            </Alert>
          )}

          {connFeedback && (
            <Alert
              variant={connFeedback.type === 'success' ? 'success' : 'danger'}
              size="sm" className="mb-3.5"
            >
              <AlertDescription>{connFeedback.text}</AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              type="button"
              onClick={handleTestServerConnection}
              disabled={connTesting || connSaving}
              className="flex-1"
            >
              {connTesting ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
              <span>{connTesting ? '测试中...' : '测试连接'}</span>
            </Button>
            <Button
              variant="primary"
              type="button"
              onClick={handleSaveServerConnection}
              disabled={connSaving || connTesting}
              className="flex-1"
            >
              {connSaving ? <Spinner className="size-3.5" aria-hidden="true" /> : <Save />}
              <span>{connSaving ? '切换中...' : '保存并生效'}</span>
            </Button>
          </div>
        </section>
        </Card>

        <Card asChild className="min-w-0 gap-3.5 px-4 md:px-5">
        <section>
          <SectionHeader
            title="当前连接状态"
            actions={
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => {
                  void loadConnectionState();
                }}
                disabled={connHealthChecking}
              >
                <RefreshCw className={cn(connHealthChecking && 'animate-spin')} />
                <span>刷新状态</span>
              </Button>
            }
          />

          <div className="flex flex-col gap-2.5 text-sm">
            <div
              className="flex flex-wrap justify-between items-center gap-2 rounded-md border bg-muted/50 px-3 py-2.5"
            >
              <span className="text-muted-foreground">当前运行模式</span>
              {(() => {
                const isRemoteActive = connActiveMode === 'remote' || !isLocalApiBase(connActiveApiBase);
                return (
                  <Badge variant={isRemoteActive ? 'primary' : 'success'}>
                    {isRemoteActive ? <Server /> : <Laptop />}
                    {isRemoteActive
                      ? authRequired
                        ? '远程团队服务端（需登录）'
                        : '免登录远程服务'
                      : '本地单机（免登录）'}
                  </Badge>
                );
              })()}
            </div>

            <div
              className="flex flex-wrap justify-between items-center gap-2 rounded-md border bg-muted/50 px-3 py-2.5"
            >
              <span className="text-muted-foreground">服务健康状态</span>
              <Badge variant={statusBadge.tone}>{statusBadge.text}</Badge>
            </div>

            <div
              className="rounded-md border bg-muted/50 px-3 py-2.5"
            >
              <div className="mb-1 text-xs text-muted-foreground">
                当前服务地址
              </div>
              <code
                className="font-mono text-xs break-all text-foreground"
              >
                {connActiveApiBase}
              </code>
            </div>

            {connActiveMode === 'local' && (
              <>
                <div
                  className="flex justify-between items-center gap-2.5 rounded-md border bg-muted/50 px-3 py-2.5"
                >
                  <span className="text-muted-foreground">本地服务访问范围</span>
                  <Badge variant={connActiveAllowLan ? 'primary' : 'neutral'}>
                    <Globe />
                    <span>
                      {isExternalLocalBackend
                        ? '由外部服务决定'
                        : connActiveAllowLan
                          ? '允许局域网同事访问'
                          : '仅本电脑使用'}
                    </span>
                  </Badge>
                </div>

                <div
                  className="flex flex-col gap-2 rounded-md border bg-muted/50 px-3 py-2.5"
                >
                  <span className="text-xs text-muted-foreground">
                    浏览器访问地址
                  </span>

                  {[
                    { label: '本机', url: localBrowserUrl },
                    ...lanBrowserUrls.map((url) => ({ label: '局域网', url })),
                  ].map((item) => (
                    <div
                      className="flex items-center justify-between gap-2 rounded-sm border bg-card px-2 py-1.5"
                      key={item.url}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <Badge
                          variant={item.label === '局域网' ? 'primary' : 'neutral'}
                          size="sm"
                          className="shrink-0 px-1.5 py-0"
                        >
                          {item.label}
                        </Badge>
                        <code
                          className="truncate font-mono text-xs text-foreground"
                          title={item.url}
                        >
                          {item.url}
                        </code>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Tooltip content={copiedBrowserUrl === item.url ? '已复制' : '复制地址'}>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            onClick={() => void handleCopyBrowserUrl(item.url)}
                            className="size-6.5"
                            aria-label={`复制 ${item.url}`}
                          >
                            {copiedBrowserUrl === item.url ? (
                              <Check className="text-success" />
                            ) : (
                              <Copy />
                            )}
                          </Button>
                        </Tooltip>
                        <Tooltip content="在浏览器打开">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            onClick={() => handleOpenBrowserUrl(item.url)}
                            className="size-6.5"
                            aria-label={`在浏览器打开 ${item.url}`}
                          >
                            <ExternalLink />
                          </Button>
                        </Tooltip>
                      </div>
                    </div>
                  ))}

                  {connActiveAllowLan && lanBrowserUrls.length === 0 && (
                    <div className="text-xs text-muted-foreground">
                      暂未检测到局域网 IPv4 地址，请检查网络连接后点击上方「刷新状态」。
                    </div>
                  )}

                  {connBackendStatus?.webHosted === false && (
                    <div className="text-2xs text-warning-strong">
                      当前为开发调试环境，暂未生成浏览器静态页面，使用正式安装包后即可直接在浏览器打开完整页面。
                    </div>
                  )}
                </div>
              </>
            )}

            {portFallbackReason && (
              <Alert variant="info" size="sm">
                <AlertCircle />
                <AlertDescription>{portFallbackReason}</AlertDescription>
              </Alert>
            )}

            {(localBackendError || (!connHealth && !isLocalStarting && !connHealthChecking && connHealthError)) && (
              <Alert variant="warning" size="sm">
                <AlertCircle />
                <AlertDescription>{localBackendError || connHealthError}</AlertDescription>
              </Alert>
            )}

            {isElectron && connActiveMode === 'local' && (
              <div className="mt-1 flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={handleRestartLocalBackend}
                  disabled={connRestarting}
                >
                  <RefreshCw className={cn(connRestarting && 'animate-spin')} />
                  <span>{connRestarting ? '重启中...' : '重启本地内置服务'}</span>
                </Button>
              </div>
            )}
          </div>
        </section>
        </Card>
      </div>
    );
  };

  const renderPreferencesTab = () => {
    const genModeOptions: Array<{ value: DefaultGenMode; label: string; desc: string }> = [
      {
        value: 'A',
        label: '结合企业知识库 + 目录编写（推荐）',
        desc: '优先引用企业知识库素材，按标书目录撰写。',
      },
      {
        value: 'B',
        label: '严格仅用企业知识库（客观资质专用）',
        desc: '严格依据企业知识库原文整理，不自由发挥。',
      },
      {
        value: 'C',
        label: '按招标要求与目录编写（无需知识库）',
        desc: '无企业知识库时，按招标要求与标书目录撰写。',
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

    // 配图尺寸与去水印的唯一设置入口：本机偏好即时保存，再同步到服务端配图模型绑定配置；同步失败需明确提示
    const syncIllustrationToBinding = (nextSize: string, nextRemoveWatermark: boolean, successNotice: string) => {
      if (!canManageLlm || !hubBindings.image.provider_id) {
        setIllustrationSyncError(null);
        flashPrefsNotice(successNotice);
        return;
      }
      const seq = ++illustrationSyncSeqRef.current;
      setIllustrationSyncError(null);
      llmApi
        .updateModelBinding('image', {
          provider_id: hubBindings.image.provider_id,
          model: hubBindings.image.model || '',
          config: {
            default_size: nextSize,
            remove_watermark: nextRemoveWatermark,
          },
        })
        .then((res) => {
          if (seq !== illustrationSyncSeqRef.current) return;
          if (res.data?.success === false) {
            throw new Error(res.data.error || '同步失败');
          }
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
          flashPrefsNotice(successNotice);
        })
        .catch((e: unknown) => {
          if (seq !== illustrationSyncSeqRef.current) return;
          setIllustrationSyncError(
            `已在本机保存，但同步到配图模型配置失败：${formatModelErrorMessage(e, '同步失败')}`,
          );
        });
    };

    const applyIllustrationSync = (patch: { defaultIllustrationSize?: string; defaultRemoveWatermark?: boolean }) => {
      updatePreferences(patch);
      syncIllustrationToBinding(
        patch.defaultIllustrationSize ?? defaultIllustrationSize,
        patch.defaultRemoveWatermark ?? defaultRemoveWatermark,
        '已自动保存生效',
      );
    };

    const handleResetPrefs = () => {
      resetPreferences();
      const resetState = usePreferencesStore.getState();
      syncIllustrationToBinding(
        resetState.defaultIllustrationSize,
        resetState.defaultRemoveWatermark,
        '已恢复默认推荐值',
      );
    };

    const selectedGenModeMeta =
      genModeOptions.find((item) => item.value === defaultGenMode) || genModeOptions[0];

    return (
      <div className="flex flex-col gap-4">
        {/* 顶部紧凑操作栏 */}
        <SectionHeader
          icon={<SlidersHorizontal />}
          title="运行参数设置"
          actions={
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={handleResetPrefs}
              className="shrink-0"
            >
              <RotateCcw />
              <span>恢复默认推荐值</span>
            </Button>
          }
          meta={
            prefsNotice ? (
              <span role="status">
                <Badge variant="success" className="text-2xs">
                  <Check /> {prefsNotice}
                </Badge>
              </span>
            ) : undefined
          }
        />

        {/* 分组 1：标书生成与任务并行策略 */}
        <Card asChild className="gap-4 px-4 md:px-5">
        <section>
          <div className="flex items-center gap-2 border-b border-b-border pb-2.5">
            <Zap className="size-4 text-primary" />
            <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              1. 标书生成与任务并行策略
            </h3>
          </div>

          <div
            className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-4"
          >
            {/* 一键批量生成并行章节数 */}
            <div
              className="flex flex-col gap-2 rounded-lg border bg-background p-3.5"
            >
              <label htmlFor="pref-batch-concurrency" className="block text-sm font-medium text-body m-0">
                一键批量生成并行章节数
              </label>
              <Select
                value={String(batchChapterConcurrency)}
                onValueChange={(value) => applyPatch({ batchChapterConcurrency: Number(value) })}
              >
                <SelectTrigger id="pref-batch-concurrency" className="bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">1 章（逐章顺序生成，最稳妥）</SelectItem>
                  <SelectItem value="2">2 章同时生成</SelectItem>
                  <SelectItem value="3">3 章同时生成（推荐）</SelectItem>
                  <SelectItem value="4">4 章同时生成</SelectItem>
                  <SelectItem value="5">5 章同时生成（适合高配额接口）</SelectItem>
                </SelectContent>
              </Select>
              <div className="text-xs leading-normal text-muted-foreground">
                同时撰写的章节数，接口限流时建议调低。
              </div>
            </div>

            {/* 智能流水线最大并行数 */}
            <div
              className="flex flex-col gap-2 rounded-lg border bg-background p-3.5"
            >
              <label htmlFor="pref-pipeline-concurrency" className="block text-sm font-medium text-body m-0">
                智能流水线最大并行数
              </label>
              <Select
                value={String(pipelineConcurrency)}
                onValueChange={(value) => applyPatch({ pipelineConcurrency: Number(value) })}
              >
                <SelectTrigger id="pref-pipeline-concurrency" className="bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">1 路（顺序执行）</SelectItem>
                  <SelectItem value="2">2 路并行</SelectItem>
                  <SelectItem value="3">3 路并行（推荐）</SelectItem>
                  <SelectItem value="4">4 路并行</SelectItem>
                  <SelectItem value="5">5 路并行</SelectItem>
                </SelectContent>
              </Select>
              <div className="text-xs leading-normal text-muted-foreground">
                智能流水线中多个任务的最大并发路数。
              </div>
            </div>
          </div>

          {/* 默认章节编写方式 */}
          <div
            className="flex flex-col gap-2 rounded-lg border bg-background p-3.5"
          >
            <label htmlFor="pref-default-gen-mode" className="block text-sm font-medium text-body m-0">
              默认章节编写方式
            </label>
            <Select
              value={defaultGenMode}
              onValueChange={(value) => applyPatch({ defaultGenMode: value as DefaultGenMode })}
            >
              <SelectTrigger id="pref-default-gen-mode" className="max-w-115 bg-card">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {genModeOptions.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="text-xs leading-normal text-muted-foreground">
              {selectedGenModeMeta.desc}
            </div>
          </div>

          {/* 按建议重写时默认保留历次修改要求 */}
          <div
            className="flex items-center justify-between gap-4 rounded-lg border bg-background p-3.5"
          >
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-foreground">
                按建议重写时默认保留历次修改要求
              </div>
              <div className="mt-1 text-xs leading-normal text-muted-foreground">
                重写时自动携带历次修改约束，防止旧要求丢失。
              </div>
            </div>
            <Switch
              checked={defaultApplyRevisionHistory}
              aria-label="按建议重写时默认保留历次修改要求"
              onCheckedChange={() => applyPatch({ defaultApplyRevisionHistory: !defaultApplyRevisionHistory })}
            />
          </div>
        </section>
        </Card>

        {/* 分组 2：AI 自动配图默认设置 */}
        <Card asChild className="gap-4 px-4 md:px-5">
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-b-border pb-2.5">
            <div className="flex items-center gap-2">
              <ImageIcon className="size-4 text-primary" />
              <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                2. AI 配图默认设置
              </h3>
            </div>
          </div>

          {illustrationSyncError && (
            <Alert variant="danger">
              <AlertCircle />
              <AlertDescription>{illustrationSyncError}</AlertDescription>
              <AlertAction>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => applyIllustrationSync({})}
                >
                  重试同步
                </Button>
              </AlertAction>
            </Alert>
          )}

          <div
            className="flex items-center justify-between gap-4 rounded-lg border bg-background p-3.5"
          >
            <div className="min-w-0 flex-1">
              <div className="text-sm font-semibold text-foreground">
                默认开启章节自动配图
              </div>
              <div className="mt-1 text-xs leading-normal text-muted-foreground">
                写标时默认自动配图，关闭可节省配图额度。
              </div>
            </div>
            <Switch
              checked={defaultEnableIllustration}
              aria-label="默认开启章节自动配图"
              onCheckedChange={() => applyPatch({ defaultEnableIllustration: !defaultEnableIllustration })}
            />
          </div>

          <div
            className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-4"
          >
            <div
              className="flex flex-col gap-2 rounded-lg border bg-background p-3.5"
            >
              <label htmlFor="pref-illustration-size" className="block text-sm font-medium text-body m-0">
                默认配图尺寸
              </label>
              <Select
                value={defaultIllustrationSize}
                onValueChange={(value) => applyIllustrationSync({ defaultIllustrationSize: value })}
              >
                <SelectTrigger id="pref-illustration-size" className="bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {IMAGE_SIZE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div
              className="flex items-center justify-between gap-4 rounded-lg border bg-background p-3.5"
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-foreground">
                  自动去水印
                </div>
                <div className="mt-1 text-xs leading-normal text-muted-foreground">
                  配图时请求无水印版本。
                </div>
              </div>
              <Switch
                checked={defaultRemoveWatermark}
                aria-label="自动去水印"
                onCheckedChange={() => applyIllustrationSync({ defaultRemoveWatermark: !defaultRemoveWatermark })}
              />
            </div>
          </div>
        </section>
        </Card>

        {/* 分组 3：标讯采集与筛选默认设置 */}
        <Card asChild className="gap-4 px-4 md:px-5">
        <section>
          <div className="flex items-center gap-2 border-b border-b-border pb-2.5">
            <Globe className="size-4 text-primary" />
            <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
              3. 标讯采集与筛选默认设置
            </h3>
          </div>

          <div
            className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-4"
          >
            <div
              className="flex flex-col gap-2 rounded-lg border bg-background p-3.5"
            >
              <label htmlFor="pref-news-lookback" className="block text-sm font-medium text-body m-0">
                默认回溯时间范围
              </label>
              <Select
                value={String(defaultNewsLookbackHours)}
                onValueChange={(value) => applyPatch({ defaultNewsLookbackHours: Number(value) })}
              >
                <SelectTrigger id="pref-news-lookback" className="bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {lookbackOptions.map((opt) => (
                    <SelectItem key={opt.value} value={String(opt.value)}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="text-xs leading-normal text-muted-foreground">
                采集时默认抓取该时间段内的新公告。
              </div>
            </div>

            <div
              className="flex flex-col gap-2 rounded-lg border bg-background p-3.5"
            >
              <label htmlFor="pref-news-max-pages" className="block text-sm font-medium text-body m-0">
                单网站默认抓取深度
              </label>
              <Select
                value={String(defaultNewsMaxPages)}
                onValueChange={(value) => applyPatch({ defaultNewsMaxPages: Number(value) })}
              >
                <SelectTrigger id="pref-news-max-pages" className="bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">最多 1 页（最快）</SelectItem>
                  <SelectItem value="2">最多 2 页（推荐）</SelectItem>
                  <SelectItem value="3">最多 3 页</SelectItem>
                  <SelectItem value="4">最多 4 页</SelectItem>
                  <SelectItem value="5">最多 5 页（最全）</SelectItem>
                </SelectContent>
              </Select>
              <div className="text-xs leading-normal text-muted-foreground">
                单个招标栏目默认最多翻阅的页数。
              </div>
            </div>
          </div>

          <div
            className="flex flex-col gap-2.5 rounded-lg border bg-background p-3.5"
          >
            <div
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <label htmlFor="pref-ai-pick-threshold" className="block text-sm font-medium text-body m-0">
                AI 挑标与筛选默认匹配度门槛
              </label>
              <Badge
                variant="primary"
                className="text-xs tabular-nums"
              >
                ≥ {defaultAiPickThreshold}% 匹配推荐
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Slider
                className="flex-[1_1_220px]"
                id="pref-ai-pick-threshold"
                aria-label="AI 挑标与筛选默认匹配度门槛"
                min={30}
                max={95}
                step={5}
                value={[defaultAiPickThreshold]}
                onValueChange={([value]) => applyPatch({ defaultAiPickThreshold: value })}
              />
              {/* 手机端四个快捷值排成 2×2，不会剩一个单独换行 */}
              <div className="flex flex-wrap gap-1.5 max-md:grid max-md:w-full max-md:grid-cols-2 max-md:[&>*]:w-full">
                {thresholdPresets.map((preset) => {
                  const isSelected = defaultAiPickThreshold === preset.value;
                  return (
                    <Button
                      variant={isSelected ? 'soft' : 'secondary'}
                      size="sm"
                      key={preset.value}
                      type="button"
                      onClick={() => applyPatch({ defaultAiPickThreshold: preset.value })}
                      aria-pressed={isSelected}
                      className="h-6.5 px-2.5 py-0 text-2xs"
                    >
                      {preset.label}
                    </Button>
                  );
                })}
              </div>
            </div>
            <div className="text-xs leading-normal text-muted-foreground">
              AI 挑标与监控筛选分数线，越高越严格（默认 65%）。
            </div>
          </div>
        </section>
        </Card>
      </div>
    );
  };

  const tabs: Array<{ key: SettingsTab; label: string; icon: React.ReactNode }> = [
    ...(canManageLlm ? [{ key: 'llm' as SettingsTab, label: '模型配置', icon: <Cpu className="size-3.5" /> }] : []),
    ...(canViewUsage
      ? [{ key: 'usage' as SettingsTab, label: '调用与用量统计', icon: <BarChart3 className="size-3.5" /> }]
      : []),
    { key: 'preferences', label: '运行参数设置', icon: <SlidersHorizontal className="size-3.5" /> },
    { key: 'templates', label: '样式模板', icon: <BookOpen className="size-3.5" /> },
    ...(canManageAgents ? [{ key: 'agents' as SettingsTab, label: '智能体', icon: <Bot className="size-3.5" /> }] : []),
    ...(canManageRbac
      ? [
          { key: 'users' as SettingsTab, label: '用户管理', icon: <Users className="size-3.5" /> },
          { key: 'rbac' as SettingsTab, label: '权限管理', icon: <Shield className="size-3.5" /> },
        ]
      : []),
    ...(isElectron
      ? [{ key: 'connection' as SettingsTab, label: '服务连接', icon: <Server className="size-3.5" /> }]
      : []),
  ];

  return (
    <PageContainer>
      <PageHeader title="平台设置" />

      {/* 页签由 URL ?tab= 驱动；切换前可能先弹出“未保存修改”确认，方向键只移动焦点，回车 / 空格才切换 */}
      <Tabs
        value={activeTab}
        onValueChange={(next) => void handleSelectTab(next as SettingsTab)}
        activationMode="manual"
        className="gap-3.5 md:gap-5"
      >
      <TabsList aria-label="平台设置分类" className="max-md:w-full">
        {tabs.map((tab) => {
          const tabTrigger = (
            <TabsTrigger key={tab.key} value={tab.key}>
              {tab.icon}
              <span>{tab.label}</span>
            </TabsTrigger>
          );
          // 仅「服务连接」名称不够直观，保留一句说明
          return tab.key === 'connection' ? (
            <Tooltip
              key={tab.key}
              title={tab.label}
              content="切换单机或远程团队服务，管理局域网访问。"
              wrapperClassName="shrink-0"
            >
              {tabTrigger}
            </Tooltip>
          ) : (
            tabTrigger
          );
        })}
      </TabsList>

      {/* 只渲染当前页签的内容（各页签的渲染函数开销较大，不为隐藏的页签提前执行） */}
      {activeTab === 'users' && canManageRbac && <TabsContent value="users">{renderUsersTab()}</TabsContent>}
      {activeTab === 'rbac' && canManageRbac && <TabsContent value="rbac">{renderRbacTab()}</TabsContent>}
      {activeTab === 'agents' && canManageAgents && (
        <TabsContent value="agents">
        <AgentSkillSettingsPanel
          agents={agents}
          skills={skills}
          loading={agentsLoading}
          loadError={agentsLoadError}
          hubProviders={hubProviders}
          defaultLlmProviderId={hubBindings.llm.provider_id}
          defaultLlmModel={hubBindings.llm.model}
          initialView={agentsInitialView}
          onViewChange={handleAgentSkillViewChange}
          onAgentsChange={setAgents}
          onRefreshAll={refreshAgentsAndSkills}
          onNavigateToLlm={canManageLlm ? () => void handleSelectTab('llm') : undefined}
          onDirtyChange={setAgentsDirty}
        />
        </TabsContent>
      )}
      {activeTab === 'llm' && canManageLlm && <TabsContent value="llm">{renderLLMTab()}</TabsContent>}
      {activeTab === 'usage' && canViewUsage && <TabsContent value="usage">{renderUsageTab()}</TabsContent>}
      {activeTab === 'templates' && (
        <TabsContent value="templates">
          <StyleTemplateSettingsPanel
            initialTemplate={searchParams.get('template') || undefined}
            onDirtyChange={setTemplatesDirty}
          />
        </TabsContent>
      )}
      {activeTab === 'connection' && isElectron && (
        <TabsContent value="connection">{renderConnectionTab()}</TabsContent>
      )}
      {activeTab === 'preferences' && <TabsContent value="preferences">{renderPreferencesTab()}</TabsContent>}
      </Tabs>
    </PageContainer>
  );
}
