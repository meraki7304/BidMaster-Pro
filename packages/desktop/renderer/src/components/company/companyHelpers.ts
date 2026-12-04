import type { Tone } from '@/lib/tone';
import { hasPermission } from '../../utils/permissions';

export type KnowledgeTab = 'kb' | 'profile' | 'assets';

export type ExpiryStatus = 'valid' | 'expiring_soon' | 'expired' | 'permanent' | 'unset';

export type PlacementTargetZone =
  | 'company_profile'
  | 'company_assets'
  | 'knowledge_base'
  | 'project_supplement'
  | 'forbidden_or_redact';

export type PlacementRiskLevel = 'safe' | 'sensitive_local' | 'warning' | 'forbidden';

export interface ShareholderItem {
  name: string;
  shareholder_type: string;
  id_no: string;
  ratio: string;
  capital: string;
}

export interface CompanyProfile {
  id: string;
  name: string;
  short_name: string;
  credit_code: string;
  registered_capital: string;
  established_date: string;
  company_type: string;
  registered_address: string;
  business_scope: string;
  phone: string;
  email: string;
  website: string;
  postal_code: string;
  bank_name: string;
  bank_account: string;
  legal_rep_name: string;
  legal_rep_title: string;
  legal_rep_phone: string;
  authorized_rep_name: string;
  authorized_rep_title: string;
  authorized_rep_phone: string;
  extra_fields: Record<string, string>;
  legal_rep_id_no: string;
  authorized_rep_id_no: string;
  shareholders: ShareholderItem[];
  is_default: boolean;
  created_by?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  asset_count?: number;
  expired_asset_count?: number;
  expiring_soon_count?: number;
  sensitive_masked?: boolean;
}

export interface CompanyProfileUpsert {
  name: string;
  short_name?: string;
  credit_code?: string;
  registered_capital?: string;
  established_date?: string;
  company_type?: string;
  registered_address?: string;
  business_scope?: string;
  phone?: string;
  email?: string;
  website?: string;
  postal_code?: string;
  bank_name?: string;
  bank_account?: string;
  legal_rep_name?: string;
  legal_rep_title?: string;
  legal_rep_phone?: string;
  authorized_rep_name?: string;
  authorized_rep_title?: string;
  authorized_rep_phone?: string;
  extra_fields?: Record<string, string>;
  legal_rep_id_no?: string;
  authorized_rep_id_no?: string;
  shareholders?: ShareholderItem[];
  is_default?: boolean;
}

export interface CompanyAsset {
  id: string;
  profile_id: string;
  slot_key: string;
  title: string;
  cert_no: string;
  issued_by: string;
  issue_date: string;
  expires_at: string | null;
  is_sensitive: boolean;
  notes: string;
  original_filename?: string;
  mime_type?: string;
  file_size?: number;
  page_count: number;
  width?: number;
  height?: number;
  sort_order?: number;
  created_at?: string | null;
  updated_at?: string | null;
  expiry_status?: ExpiryStatus;
  days_remaining?: number | null;
  sensitive_masked?: boolean;
}

export interface CompanyAssetUpdate {
  slot_key?: string;
  title?: string;
  cert_no?: string;
  issued_by?: string;
  issue_date?: string;
  expires_at?: string;
  is_sensitive?: boolean;
  notes?: string;
}

export interface UploadCompanyAssetPayload {
  file: File;
  slot_key: string;
  title?: string;
  cert_no?: string;
  issued_by?: string;
  issue_date?: string;
  expires_at?: string;
  is_sensitive?: boolean;
  notes?: string;
  replace_existing?: boolean;
  page_range?: string;
}

export interface AssetSlotMeta {
  slot_key: string;
  label: string;
  category: string;
  sensitive: boolean;
  multi_allowed: boolean;
  description: string;
  max_pdf_pages?: number;
}

export interface PlaceholderSpec {
  key: string;
  token: string;
  label: string;
  group: 'basic' | 'bank' | 'reps' | 'sensitive';
  sensitive?: boolean;
  field?: keyof CompanyProfile;
  description?: string;
}

export interface AdvisorExampleItem {
  label: string;
  query: string;
}

export interface PlacementAdviseRequest {
  query?: string;
  filename?: string;
  file_ext?: string;
  file_size?: number | null;
  is_scanned_hint?: boolean | null;
  use_llm?: boolean;
}

export interface PlacementAdviseReasons {
  ocr_embedding: string;
  privacy: string;
  dark_bid: string;
}

export interface PlacementAdviseItem {
  subject: string;
  target_zone: PlacementTargetZone | string;
  target_label: string;
  slot_key?: string | null;
  slot_label?: string | null;
  recommended_kb_name?: string | null;
  risk_level: PlacementRiskLevel | string;
  reasons: PlacementAdviseReasons;
  dual_track_tip?: string | null;
  action_label: string;
  action_route: string;
}

export interface PlacementAdviseResponse {
  success: boolean;
  engine_mode: 'rule' | 'hybrid_llm' | string;
  llm_used: boolean;
  summary: string;
  items: PlacementAdviseItem[];
}

export interface AssistantHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface AssistantActionItem {
  label: string;
  route: string;
}

export interface AssistantChatRequest {
  message: string;
  history?: AssistantHistoryItem[];
  current_route?: string;
  current_tab?: string;
  use_llm?: boolean;
}

export interface AssistantChatResponse {
  success: boolean;
  reply: string;
  engine_mode: 'rule' | 'llm' | string;
  llm_used: boolean;
  actions: AssistantActionItem[];
  suggested_questions: string[];
}

export interface ProjectAssistantCitation {
  section_or_doc?: string;
  file_name?: string;
  doc_id?: string;
  page?: number | null;
  line_start?: number | null;
  quote: string;
  verified?: boolean;
}

export type AssistantTabMode = 'project' | 'system';

export interface ProjectAssistantChatRequest {
  message: string;
  history?: AssistantHistoryItem[];
  current_route?: string;
  current_tab?: string;
  active_chapter_id?: string;
  active_chapter_title?: string;
  current_outline?: unknown;
  current_chapter_content?: string;
  selected_sub_node_ids?: string[];
  current_chapter_supplement?: string;
  save_history?: boolean;
}

export interface ProjectAssistantChatResponse {
  success?: boolean;
  reply: string;
  project_id?: string;
  project_name?: string;
  stage?: string;
  stage_label?: string;
  citations?: ProjectAssistantCitation[];
  actions?: AssistantActionItem[];
  suggested_questions?: string[];
  not_mentioned?: boolean;
  engine_mode?: string;
  llm_used?: boolean;
}

export interface ProjectAssistantHistoryTurn {
  id?: string;
  question?: string;
  answer?: string;
  citations?: ProjectAssistantCitation[];
  not_mentioned?: boolean;
  stage?: string;
  stage_label?: string;
  tender_version?: string;
  created_at?: string;
}

export interface ProjectAssistantHistoryResponse {
  project_id?: string;
  tender_version?: string;
  total?: number;
  items?: ProjectAssistantHistoryTurn[];
}

export interface AssistantPageContext {
  route: string;
  tab: string;
  label: string;
}

export interface AssistantInlineToken {
  type: 'text' | 'bold' | 'code';
  value: string;
}

export type AssistantTextBlock =
  | { type: 'paragraph'; lines: AssistantInlineToken[][] }
  | { type: 'ul'; items: AssistantInlineToken[][] }
  | { type: 'ol'; items: AssistantInlineToken[][] };

export interface ParsedKnowledgeQuery {
  tab: KnowledgeTab;
  slot: string;
  section: string;
  suggestKb: string;
  openAdvisor: boolean;
}

export interface PermissionUserLike {
  role?: string | null;
  roles?: Array<{ name?: string | null }> | null;
  permissions?: string[] | null;
}

export const FALLBACK_STANDARD_ASSET_SLOTS: AssetSlotMeta[] = [
  {
    slot_key: 'business_license',
    label: '营业执照',
    category: '基础核心证照',
    sensitive: false,
    multi_allowed: false,
    description: '三证合一营业执照副本扫描件或高清照片',
  },
  {
    slot_key: 'bank_permit',
    label: '开户许可证 / 基本户信息',
    category: '基础核心证照',
    sensitive: false,
    multi_allowed: false,
    description: '基本存款账户信息表或开户许可证原件扫描件',
  },
  {
    slot_key: 'legal_rep_id_front',
    label: '法人身份证人像面',
    category: '身份敏感原件',
    sensitive: true,
    multi_allowed: false,
    description: '法定代表人身份证正面（人像面），仅本地隔离保存',
  },
  {
    slot_key: 'legal_rep_id_back',
    label: '法人身份证国徽面',
    category: '身份敏感原件',
    sensitive: true,
    multi_allowed: false,
    description: '法定代表人身份证反面（国徽面），导出时与正面自动成对排版',
  },
  {
    slot_key: 'authorized_rep_id_front',
    label: '授权代表身份证人像面',
    category: '身份敏感原件',
    sensitive: true,
    multi_allowed: false,
    description: '委托代理人/授权代表身份证正面（人像面），仅本地隔离保存',
  },
  {
    slot_key: 'authorized_rep_id_back',
    label: '授权代表身份证国徽面',
    category: '身份敏感原件',
    sensitive: true,
    multi_allowed: false,
    description: '委托代理人/授权代表身份证反面（国徽面），导出时自动成对排版',
  },
  {
    slot_key: 'shareholder_id',
    label: '股东身份证 / 主体资格证明',
    category: '身份敏感原件',
    sensitive: true,
    multi_allowed: true,
    description: '自然人股东身份证或法人股东营业执照，可按股东上传多份',
  },
  {
    slot_key: 'iso_9001',
    label: 'ISO9001 质量管理体系认证',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: false,
    description: '质量管理体系认证证书扫描件（建议填写有效期以便过期预警）',
  },
  {
    slot_key: 'iso_14001',
    label: 'ISO14001 环境管理体系认证',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: false,
    description: '环境管理体系认证证书扫描件',
  },
  {
    slot_key: 'iso_45001',
    label: 'ISO45001 职业健康安全认证',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: false,
    description: '职业健康安全管理体系认证证书扫描件',
  },
  {
    slot_key: 'iso_27001',
    label: 'ISO27001 信息安全管理体系认证',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: false,
    description: '信息安全管理体系认证证书扫描件',
  },
  {
    slot_key: 'iso_20000',
    label: 'ISO20000 信息技术服务认证',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: false,
    description: '信息技术服务管理体系认证证书扫描件',
  },
  {
    slot_key: 'cmmi',
    label: 'CMMI 资质证书',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: false,
    description: '软件能力成熟度模型集成评估证书',
  },
  {
    slot_key: 'qualification_cert',
    label: '行业资质证书',
    category: '体系与行业资质',
    sensitive: false,
    multi_allowed: true,
    description: '高新技术企业、电子与智能化、安防、ITSS 等多类行业资质证书',
    max_pdf_pages: 40,
  },
  {
    slot_key: 'credit_report',
    label: '信用记录截图',
    category: '信用财务与完税',
    sensitive: false,
    multi_allowed: true,
    description: '信用中国、中国政府采购网等无失信/重大违法记录查询截图',
    max_pdf_pages: 20,
  },
  {
    slot_key: 'audit_report',
    label: '财务审计报告 / 关键页',
    category: '信用财务与完税',
    sensitive: true,
    multi_allowed: true,
    description: '近三年审计报告完整版或关键盖章页（单份最高 80 页，支持按页码范围截取，严格本地保密保存）',
    max_pdf_pages: 80,
  },
  {
    slot_key: 'tax_social_proof',
    label: '完税与社保证明',
    category: '信用财务与完税',
    sensitive: false,
    multi_allowed: true,
    description: '近期依法缴纳税收和社会保障资金的电子缴款凭证/证明',
    max_pdf_pages: 40,
  },
  {
    slot_key: 'other_cert',
    label: '其他证照原件',
    category: '其他证照',
    sensitive: false,
    multi_allowed: true,
    description: '软件著作权、专利证书、授权书、获奖证书等其他扫描原件',
    max_pdf_pages: 40,
  },
];

export const FALLBACK_PLACEHOLDER_SPECS: PlaceholderSpec[] = [
  { key: 'company.name', token: '{{company.name}}', label: '企业全称', group: 'basic', field: 'name' },
  { key: 'company.short_name', token: '{{company.short_name}}', label: '企业简称', group: 'basic', field: 'short_name' },
  { key: 'company.credit_code', token: '{{company.credit_code}}', label: '统一社会信用代码', group: 'basic', field: 'credit_code' },
  { key: 'company.registered_capital', token: '{{company.registered_capital}}', label: '注册资本', group: 'basic', field: 'registered_capital' },
  { key: 'company.established_date', token: '{{company.established_date}}', label: '成立日期', group: 'basic', field: 'established_date' },
  { key: 'company.company_type', token: '{{company.company_type}}', label: '企业类型', group: 'basic', field: 'company_type' },
  { key: 'company.address', token: '{{company.address}}', label: '注册地址', group: 'basic', field: 'registered_address' },
  { key: 'company.postal_code', token: '{{company.postal_code}}', label: '邮政编码', group: 'basic', field: 'postal_code' },
  { key: 'company.phone', token: '{{company.phone}}', label: '联系电话', group: 'basic', field: 'phone' },
  { key: 'company.email', token: '{{company.email}}', label: '联系邮箱', group: 'basic', field: 'email' },
  { key: 'company.website', token: '{{company.website}}', label: '企业官网', group: 'basic', field: 'website' },
  { key: 'company.business_scope', token: '{{company.business_scope}}', label: '经营范围', group: 'basic', field: 'business_scope' },
  { key: 'company.bank_name', token: '{{company.bank_name}}', label: '开户银行', group: 'bank', field: 'bank_name' },
  { key: 'company.bank_account', token: '{{company.bank_account}}', label: '基本户账号', group: 'bank', field: 'bank_account' },
  { key: 'legal_rep.name', token: '{{legal_rep.name}}', label: '法定代表人姓名', group: 'reps', field: 'legal_rep_name' },
  { key: 'legal_rep.title', token: '{{legal_rep.title}}', label: '法定代表人职务', group: 'reps', field: 'legal_rep_title' },
  { key: 'legal_rep.phone', token: '{{legal_rep.phone}}', label: '法定代表人电话', group: 'reps', field: 'legal_rep_phone' },
  { key: 'authorized_rep.name', token: '{{authorized_rep.name}}', label: '授权代表姓名', group: 'reps', field: 'authorized_rep_name' },
  { key: 'authorized_rep.title', token: '{{authorized_rep.title}}', label: '授权代表职务', group: 'reps', field: 'authorized_rep_title' },
  { key: 'authorized_rep.phone', token: '{{authorized_rep.phone}}', label: '授权代表电话', group: 'reps', field: 'authorized_rep_phone' },
  {
    key: 'legal_rep.id_no',
    token: '{{legal_rep.id_no}}',
    label: '法人身份证号（仅本地）',
    group: 'sensitive',
    sensitive: true,
    field: 'legal_rep_id_no',
  },
  {
    key: 'authorized_rep.id_no',
    token: '{{authorized_rep.id_no}}',
    label: '授权代表身份证号（仅本地）',
    group: 'sensitive',
    sensitive: true,
    field: 'authorized_rep_id_no',
  },
  {
    key: 'shareholders.table',
    token: '{{shareholders.table}}',
    label: '股东及出资结构表（仅本地）',
    group: 'sensitive',
    sensitive: true,
    field: 'shareholders',
  },
];

export const FALLBACK_ADVISOR_EXAMPLES: AdvisorExampleItem[] = [
  { label: '股东身份证扫描件', query: '股东身份证扫描件应该放哪里？' },
  { label: '营业执照副本', query: '公司营业执照副本扫描件应该放哪里？' },
  { label: 'ISO9001证书', query: 'ISO9001 质量管理体系认证证书 PDF 扫描件放哪里？' },
  { label: '历史中标技术标Word', query: '去年中标的历史技术标 Word 文档应该放哪里？' },
  { label: '产品技术白皮书', query: '产品技术白皮书和参数规格手册应该放哪里？' },
  { label: '内部报价底价表', query: '公司内部成本核算表和报价底价表可以上传吗？' },
  { label: '法人身份证正反面', query: '法定代表人身份证正反面照片和身份证号放哪里？' },
  { label: '本次招标文件与补遗', query: '这次项目的招标文件、答疑补遗和项目专属驻场名单应该放哪里？' },
];

const VALID_KNOWLEDGE_TABS = new Set<KnowledgeTab>(['kb', 'profile', 'assets']);

const TRUTHY_ADVISOR_FLAGS = new Set(['1', 'true', 'open', 'yes']);

export function parseKnowledgeSearchParams(
  input: URLSearchParams | string | null | undefined,
): ParsedKnowledgeQuery {
  const params =
    typeof input === 'string'
      ? new URLSearchParams(input.startsWith('?') ? input.slice(1) : input)
      : input instanceof URLSearchParams
        ? input
        : new URLSearchParams();

  const rawTab = (params.get('tab') || '').trim().toLowerCase();
  const tab: KnowledgeTab = VALID_KNOWLEDGE_TABS.has(rawTab as KnowledgeTab)
    ? (rawTab as KnowledgeTab)
    : 'kb';

  const rawAdvisor = (params.get('advisor') || '').trim().toLowerCase();
  const rawAssistant = (params.get('assistant') || '').trim().toLowerCase();
  const openAdvisor =
    TRUTHY_ADVISOR_FLAGS.has(rawAdvisor) ||
    TRUTHY_ADVISOR_FLAGS.has(rawAssistant) ||
    rawTab === 'advisor';

  return {
    tab,
    slot: (params.get('slot') || '').trim(),
    section: (params.get('section') || '').trim().toLowerCase(),
    suggestKb: (params.get('suggest_kb') || '').trim(),
    openAdvisor,
  };
}

export const OPEN_GLOBAL_ASSISTANT_EVENT = 'bidmaster:open-global-assistant';
export const OPEN_PLACEMENT_ADVISOR_EVENT = 'bidmaster:open-placement-advisor';
export const FLOATING_ADVISOR_DOCKED_STORAGE_KEY = 'bidmaster_floating_advisor_docked';

export interface OpenGlobalAssistantDetail {
  prefill?: string;
  query?: string;
  mode?: AssistantTabMode;
}

export interface AdvisorUrlTriggerResult {
  shouldOpen: boolean;
  cleanedSearch: string | null;
}

export function openGlobalAssistant(detail?: OpenGlobalAssistantDetail): void {
  if (typeof window === 'undefined') return;
  const normalizedDetail = detail
    ? {
        prefill: detail.prefill ?? detail.query ?? '',
        query: detail.query ?? detail.prefill ?? '',
        ...(detail.mode === 'project' || detail.mode === 'system' ? { mode: detail.mode } : {}),
      }
    : undefined;
  window.dispatchEvent(new CustomEvent(OPEN_GLOBAL_ASSISTANT_EVENT, { detail: normalizedDetail }));
}

export function openFloatingPlacementAdvisor(detail?: { query?: string; prefill?: string }): void {
  if (typeof window === 'undefined') return;
  const normalizedDetail = detail
    ? { prefill: detail.prefill ?? detail.query ?? '', query: detail.query ?? detail.prefill ?? '' }
    : undefined;
  window.dispatchEvent(new CustomEvent(OPEN_PLACEMENT_ADVISOR_EVENT, { detail: normalizedDetail }));
}

/**
 * 判断 URL 触发参数是否显式指向资料归类/软件指南（如 ?advisor=1 或旧链接 /knowledge?tab=advisor）。
 * 返回 'system' 表示应强制切到「软件使用指南」Tab；返回 null 表示沿用当前页面默认 Tab。
 */
export function resolveAssistantUrlTriggerMode(
  pathname: string,
  search: string | URLSearchParams | null | undefined,
): AssistantTabMode | null {
  const params =
    typeof search === 'string'
      ? new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
      : search instanceof URLSearchParams
        ? new URLSearchParams(search.toString())
        : new URLSearchParams();

  const rawAdvisor = (params.get('advisor') || '').trim().toLowerCase();
  const hasAdvisorFlag = TRUTHY_ADVISOR_FLAGS.has(rawAdvisor);
  const isKnowledgePath = pathname === '/knowledge' || pathname.startsWith('/knowledge/');
  const rawTab = (params.get('tab') || '').trim().toLowerCase();
  const hasLegacyAdvisorTab = isKnowledgePath && rawTab === 'advisor';

  if (hasAdvisorFlag || hasLegacyAdvisorTab) {
    return 'system';
  }
  return null;
}

export function parseAdvisorUrlTrigger(
  pathname: string,
  search: string | URLSearchParams | null | undefined,
): AdvisorUrlTriggerResult {
  const params =
    typeof search === 'string'
      ? new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
      : search instanceof URLSearchParams
        ? new URLSearchParams(search.toString())
        : new URLSearchParams();

  const rawAdvisor = (params.get('advisor') || '').trim().toLowerCase();
  const rawAssistant = (params.get('assistant') || '').trim().toLowerCase();
  const hasAdvisorFlag = TRUTHY_ADVISOR_FLAGS.has(rawAdvisor);
  const hasAssistantFlag = TRUTHY_ADVISOR_FLAGS.has(rawAssistant);
  const isKnowledgePath = pathname === '/knowledge' || pathname.startsWith('/knowledge/');
  const rawTab = (params.get('tab') || '').trim().toLowerCase();
  const hasLegacyAdvisorTab = isKnowledgePath && rawTab === 'advisor';

  if (!hasAdvisorFlag && !hasAssistantFlag && !hasLegacyAdvisorTab) {
    return { shouldOpen: false, cleanedSearch: null };
  }

  const next = new URLSearchParams(params.toString());
  if (hasAdvisorFlag) {
    next.delete('advisor');
  }
  if (hasAssistantFlag) {
    next.delete('assistant');
  }
  if (hasLegacyAdvisorTab) {
    next.set('tab', 'kb');
  }
  const qs = next.toString();
  return {
    shouldOpen: true,
    cleanedSearch: qs ? `?${qs}` : '',
  };
}

export const parseAssistantUrlTrigger = parseAdvisorUrlTrigger;

export function readFloatingAdvisorDocked(
  storage?: Pick<Storage, 'getItem'> | null,
): boolean {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    return target?.getItem(FLOATING_ADVISOR_DOCKED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeFloatingAdvisorDocked(
  docked: boolean,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    target?.setItem(FLOATING_ADVISOR_DOCKED_STORAGE_KEY, docked ? '1' : '0');
  } catch {
    // 忽略本地存储写入异常
  }
}

export function buildKnowledgeUrl(options: {
  tab?: KnowledgeTab;
  slot?: string;
  section?: string;
  suggestKb?: string;
  advisor?: boolean;
}): string {
  const params = new URLSearchParams();
  if (options.tab) {
    params.set('tab', options.tab);
  }
  if (options.slot?.trim()) {
    params.set('slot', options.slot.trim());
  }
  if (options.section?.trim()) {
    params.set('section', options.section.trim());
  }
  if (options.suggestKb?.trim()) {
    params.set('suggest_kb', options.suggestKb.trim());
  }
  if (options.advisor) {
    params.set('advisor', '1');
  }
  const qs = params.toString();
  return qs ? `/knowledge?${qs}` : '/knowledge';
}

const ALLOWED_ROUTE_PREFIXES = [
  '/dashboard',
  '/news',
  '/knowledge',
  '/interpret',
  '/generate',
  '/export',
  '/check',
  '/format',
  '/template-filler',
  '/settings',
  '/admin',
];

const ALLOWED_ASSISTANT_PATHNAMES = new Set<string>(ALLOWED_ROUTE_PREFIXES);

const ALLOWED_ASSISTANT_QUERY_KEYS_BY_PATH: Record<string, Set<string>> = {
  '/dashboard': new Set(),
  '/news': new Set(['tab', 'view']),
  '/interpret': new Set(['tab', 'view']),
  '/generate': new Set(['tab', 'drawer', 'view']),
  '/export': new Set(['tab', 'view']),
  '/check': new Set(['mode', 'tab', 'view']),
  '/format': new Set(['tab', 'mode', 'view']),
  '/template-filler': new Set(['tab', 'view']),
  '/knowledge': new Set(['tab', 'section', 'slot', 'suggest_kb']),
  '/settings': new Set(['tab', 'view', 'section']),
  '/admin': new Set(['tab', 'sub']),
};

const ALLOWED_ASSISTANT_QUERY_VALUES: Record<string, Set<string>> = {
  '/knowledge:tab': new Set(['kb', 'profile', 'assets']),
  '/knowledge:section': new Set(['sensitive', 'basic', 'bank', 'reps']),
  '/generate:tab': new Set(['outline', 'generate']),
  '/generate:drawer': new Set(['supplement', 'revision']),
  '/check:mode': new Set(['project', 'upload']),
  '/format:tab': new Set(['format', 'check', 'diff', 'revision']),
  '/format:mode': new Set(['format', 'pdf', 'check', 'diff', 'beautify']),
  '/settings:tab': new Set([
    'llm',
    'agents',
    'skills',
    'templates',
    'preferences',
    'rbac',
    'users',
    'usage',
    'connection',
  ]),
  '/settings:view': new Set(['agents', 'skills']),
  '/admin:tab': new Set(['overview', 'projects', 'usage', 'members']),
};

const SAFE_ASSISTANT_SLUG_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const FORBIDDEN_ASSISTANT_URL_TOKENS = [
  'http:',
  'https:',
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  '//',
  '\\',
  '..',
  '<',
  '>',
];

function containsControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function hasForbiddenTokenPlain(text: string): boolean {
  if (!text || containsControlChars(text)) return true;
  const lower = text.toLowerCase();
  return FORBIDDEN_ASSISTANT_URL_TOKENS.some((tok) => lower.includes(tok));
}

function hasForbiddenRawUrlToken(raw: string): boolean {
  if (hasForbiddenTokenPlain(raw)) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return true;
  }
  return hasForbiddenTokenPlain(decoded);
}

function hasForbiddenDecodedValueToken(val: string): boolean {
  if (hasForbiddenTokenPlain(val)) return true;
  try {
    const decodedAgain = decodeURIComponent(val);
    if (hasForbiddenTokenPlain(decodedAgain)) return true;
  } catch {
    // 已解码文本中的普通百分号按字面保留（非 suggest_kb 字段会被白名单正则拦截）
  }
  return false;
}

export interface AssistantHistorySourceItem {
  role: 'user' | 'assistant';
  content: string;
  failed?: boolean;
}

/** 构造发送给后端的干净对话历史：过滤失败与孤立未回复的 user 消息，确保严格 user/assistant 交替。 */
export function buildCleanAssistantHistory(
  messages: readonly AssistantHistorySourceItem[],
  maxTurns: number = 8,
): AssistantHistoryItem[] {
  const deduped: AssistantHistoryItem[] = [];
  for (const item of messages) {
    if (!item || item.failed) continue;
    const content = String(item.content || '').trim();
    if (!content) continue;
    if (deduped.length > 0 && deduped[deduped.length - 1].role === item.role) {
      deduped[deduped.length - 1] = { role: item.role, content };
    } else {
      deduped.push({ role: item.role, content });
    }
  }
  while (deduped.length > 0 && deduped[deduped.length - 1].role === 'user') {
    deduped.pop();
  }
  const sliced = maxTurns > 0 ? deduped.slice(-maxTurns) : [];
  while (sliced.length > 0 && sliced[0].role === 'assistant') {
    sliced.shift();
  }
  return sliced;
}

export function normalizeAssistantActionRoute(rawRoute?: string | null): string {
  const raw = (rawRoute || '').trim();
  if (!raw || !raw.startsWith('/')) return '';
  if (raw.includes('#')) return '';
  if (hasForbiddenRawUrlToken(raw)) return '';

  const qIdx = raw.indexOf('?');
  const rawPath = qIdx === -1 ? raw : raw.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? '' : raw.slice(qIdx + 1);

  if (rawPath.includes(':')) return '';

  const pathname = rawPath === '/' ? '/dashboard' : rawPath.replace(/\/+$/, '') || '/dashboard';
  if (!ALLOWED_ASSISTANT_PATHNAMES.has(pathname)) {
    return '';
  }

  if (!rawQuery) {
    return pathname;
  }

  const allowedKeys = ALLOWED_ASSISTANT_QUERY_KEYS_BY_PATH[pathname];
  if (!allowedKeys || allowedKeys.size === 0) {
    return pathname;
  }

  const params = new URLSearchParams(rawQuery);
  const seenKeys = new Set<string>();
  const cleanPairs: Array<[string, string]> = [];

  for (const [rawKey, rawVal] of params.entries()) {
    const k = rawKey.trim();
    let v = rawVal.trim();
    if (!k || !v || !allowedKeys.has(k) || seenKeys.has(k)) continue;
    if (v.length > 120 || hasForbiddenDecodedValueToken(v)) continue;

    const enumAllowed = ALLOWED_ASSISTANT_QUERY_VALUES[`${pathname}:${k}`];
    if (enumAllowed) {
      const vNorm = v.toLowerCase();
      if (!enumAllowed.has(vNorm)) continue;
      v = vNorm;
    } else if (pathname === '/knowledge' && k === 'slot') {
      const slotCheck = validateCustomSlotKey(v);
      if (!slotCheck.valid) continue;
      v = slotCheck.normalized;
    } else if (pathname === '/knowledge' && k === 'suggest_kb') {
      if (v.length > 64 || v.includes('/') || v.includes('\\')) continue;
    } else {
      if (!SAFE_ASSISTANT_SLUG_RE.test(v)) continue;
    }

    seenKeys.add(k);
    cleanPairs.push([k, v]);
  }

  if (cleanPairs.length === 0) {
    return pathname;
  }

  const qs = cleanPairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${pathname}?${qs}`;
}

export function normalizeAdvisorActionRoute(
  rawRoute?: string | null,
  item?: Partial<Pick<PlacementAdviseItem, 'target_zone' | 'slot_key' | 'recommended_kb_name' | 'subject'>>,
): string {
  const trimmed = (rawRoute || '').trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('..') && !/[\\\r\n\0]/.test(trimmed)) {
    const pathname = trimmed.split('?')[0];
    if (ALLOWED_ROUTE_PREFIXES.includes(pathname)) {
      return trimmed;
    }
  }

  const zone = (item?.target_zone || '').trim();
  if (zone === 'company_profile') {
    const subject = item?.subject || '';
    const isSensitive = /(身份证|证件号|股东|出资|敏感)/.test(subject);
    return buildKnowledgeUrl({
      tab: 'profile',
      section: isSensitive ? 'sensitive' : undefined,
    });
  }
  if (zone === 'company_assets') {
    return buildKnowledgeUrl({
      tab: 'assets',
      slot: item?.slot_key || undefined,
    });
  }
  if (zone === 'knowledge_base') {
    return buildKnowledgeUrl({
      tab: 'kb',
      suggestKb: item?.recommended_kb_name || undefined,
    });
  }
  if (zone === 'project_supplement') {
    const subject = item?.subject || '';
    if (/(招标|补遗|答疑|澄清|采购文件)/.test(subject)) {
      return '/interpret';
    }
    return '/generate?tab=generate&drawer=supplement';
  }
  return '';
}

function toSearchParams(search?: string | URLSearchParams | null): URLSearchParams {
  if (typeof search === 'string') {
    return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  }
  if (search instanceof URLSearchParams) {
    return new URLSearchParams(search.toString());
  }
  return new URLSearchParams();
}

const ADMIN_TAB_LABELS: Record<string, string> = {
  overview: '数据总览',
  projects: '全部项目',
  usage: '用量与费用',
  members: '成员与日志',
};

const SETTINGS_TAB_LABELS: Record<string, string> = {
  llm: '模型配置',
  agents: '智能体配置',
  skills: '技能库',
  templates: '样式模板',
  preferences: '偏好设置',
  users: '用户管理',
  rbac: '角色权限',
  usage: '用量统计',
  connection: '服务连接',
};

const FORMAT_TAB_LABELS: Record<string, string> = {
  format: '文档排版',
  check: '格式检查',
  diff: '差异对比',
  revision: '修订对比',
};

const GENERATE_TAB_LABELS: Record<string, string> = {
  outline: '目录编排',
  generate: '章节生成',
  gate: '质量门禁',
};

export function getAssistantPageContext(
  pathname: string,
  search?: string | URLSearchParams | null,
): AssistantPageContext {
  const cleanPath = (pathname || '/').trim().replace(/\/+$/, '') || '/';
  const route = cleanPath === '/' ? '/dashboard' : cleanPath;
  const params = toSearchParams(search);
  const rawTab = (params.get('tab') || '').trim().toLowerCase();
  const rawMode = (params.get('mode') || '').trim().toLowerCase();
  const rawDrawer = (params.get('drawer') || '').trim().toLowerCase();
  const rawSection = (params.get('section') || '').trim().toLowerCase();
  const rawView = (params.get('view') || '').trim().toLowerCase();

  if (route === '/knowledge') {
    const tab: KnowledgeTab = VALID_KNOWLEDGE_TABS.has(rawTab as KnowledgeTab)
      ? (rawTab as KnowledgeTab)
      : 'kb';
    if (tab === 'profile') {
      return {
        route,
        tab,
        label:
          rawSection === 'sensitive'
            ? '知识库 · 企业敏感档案'
            : '知识库 · 企业基础档案',
      };
    }
    if (tab === 'assets') {
      return {
        route,
        tab,
        label: '知识库 · 资质证照库',
      };
    }
    return {
      route,
      tab: 'kb',
      label: '知识库 · 参考文档库',
    };
  }

  if (route === '/export') {
    return { route, tab: '', label: '标书导出' };
  }

  if (route === '/generate') {
    if (rawDrawer === 'supplement') {
      return { route, tab: 'supplement', label: '投标生成 · 补充素材' };
    }
    if (rawTab && GENERATE_TAB_LABELS[rawTab]) {
      return { route, tab: rawTab, label: `投标生成 · ${GENERATE_TAB_LABELS[rawTab]}` };
    }
    return { route, tab: '', label: '投标生成' };
  }

  if (route === '/interpret') {
    return { route, tab: '', label: '招标解读' };
  }

  if (route === '/check') {
    if (rawMode === 'project') {
      return { route, tab: 'project', label: '标书合规审查 · 站内项目体检' };
    }
    if (rawMode === 'upload') {
      return { route, tab: 'upload', label: '标书合规审查 · 外部标书对比' };
    }
    return { route, tab: '', label: '标书合规审查' };
  }

  if (route === '/format') {
    if (rawTab && FORMAT_TAB_LABELS[rawTab]) {
      return { route, tab: rawTab, label: `Word 排版 · ${FORMAT_TAB_LABELS[rawTab]}` };
    }
    return { route, tab: '', label: 'Word 排版' };
  }

  if (route === '/template-filler') {
    return { route, tab: '', label: '需求书填充' };
  }

  if (route === '/news') {
    return { route, tab: '', label: '资讯中心' };
  }

  if (route === '/admin') {
    if (rawTab && ADMIN_TAB_LABELS[rawTab]) {
      return { route, tab: rawTab, label: `管理中心 · ${ADMIN_TAB_LABELS[rawTab]}` };
    }
    return { route, tab: '', label: '管理中心' };
  }

  if (route === '/settings') {
    if (rawTab === 'agents' && rawView === 'skills') {
      return { route, tab: 'skills', label: '平台设置 · 技能库' };
    }
    if (rawTab && SETTINGS_TAB_LABELS[rawTab]) {
      return { route, tab: rawTab, label: `平台设置 · ${SETTINGS_TAB_LABELS[rawTab]}` };
    }
    return { route, tab: '', label: '平台设置' };
  }

  if (route === '/dashboard') {
    return { route: '/dashboard', tab: '', label: '工作台' };
  }

  return { route: '/dashboard', tab: '', label: '工作台' };
}

export function getRouteStarterQuestions(
  pathname: string,
  search?: string | URLSearchParams | null,
): string[] {
  const ctx = getAssistantPageContext(pathname, search);

  if (ctx.route === '/knowledge') {
    const base = [
      '营业执照和股东身份证放哪儿？',
      '参考文档库、企业档案、资质证照库有啥区别？',
      '纯图片扫描件 PDF 传知识库能检索吗？',
    ];
    if (ctx.tab === 'profile') {
      return [...base, '企业档案里的身份证号和股东表会发给大模型吗？'];
    }
    if (ctx.tab === 'assets') {
      return [...base, '上传证照后怎么在正文里自动贴图？'];
    }
    return [...base, '历史中标标书和内部报价底价表都能传知识库吗？'];
  }

  if (ctx.route === '/export') {
    return [
      '怎么给证照自动加投标水印？',
      '技术标暗标怎么防泄密？',
      '证照过期被拦截怎么办？',
      '导出的 Word 目录没页码怎么更新？',
    ];
  }

  if (ctx.route === '/generate') {
    const fourth =
      ctx.tab === 'outline'
        ? '评分表里的加分项怎么对应到投标目录？'
        : '本次项目专属的驻场名单和参数偏离表放哪儿？';
    return [
      '怎么引用知识库和企业占位符？',
      '资质业绩章怎么防止 AI 编造假数据？',
      '正文怎么插入营业执照和法人身份证贴图？',
      fourth,
    ];
  }

  if (ctx.route === '/interpret') {
    return [
      '招标文件解析后收到答疑补遗怎么重跑？',
      '纯扫描件 PDF 招标文件或评分表提取不全怎么办？',
      '招标解读里的 ★ 和 ▲ 红线条款分别怎么处理？',
      '解读完成后怎么进入目录编排与正文生成？',
    ];
  }

  if (ctx.route === '/check') {
    return [
      '站内项目体检和外部标书对比有什么区别？',
      '废标自查里的线下人工核销项怎么确认通过？',
      '合规检查发现偏离或漏项怎么快速定位修改？',
    ];
  }

  if (ctx.route === '/format') {
    return [
      '老旧 .doc 或外部 Word 怎么转成标准 .docx 排版？',
      '深度美化能自动去掉标题双重编号和空行吗？',
      '双版本标书修订对比怎么保留批注和修改痕迹？',
    ];
  }

  if (ctx.route === '/template-filler') {
    return [
      '需求书填充会修改原模板的表格边框和合并单元格吗？',
      '企业档案里的身份证号和银行账号会外发给大模型吗？',
      '知识库里没有数据的字段会被 AI 编造吗？',
    ];
  }

  if (ctx.route === '/news') {
    return [
      '源头直采搜不到商机，关键词怎么写更准？',
      'AI 挑标筛选出的高匹配商机怎么一键立项？',
      '怎么把采集到的招标公告快速转成投标项目？',
    ];
  }

  if (ctx.route === '/admin') {
    return [
      '如何查看全团队项目进度与截标提醒？',
      '费用账单里的模型单价在哪里配置？',
      '普通成员和管理员的权限有什么区别？',
    ];
  }

  if (ctx.route === '/settings') {
    return [
      '对话模型、检索模型和配图模型分别在哪里配置？',
      '更换检索模型后搜不到资料怎么办？',
      '团队模式下谁能查看法人身份证号和股东敏感信息？',
      '样式模板和默认生成并发数在哪里调整？',
    ];
  }

  return [
    '从新建项目到导出标书的标准流程是什么？',
    '为什么投标生成和标书导出菜单现在是锁定状态？',
    '营业执照、历史标书和项目补遗分别放哪儿？',
    '第一次使用 BidMaster Pro 需要先配置哪些模型？',
  ];
}

export const PROJECT_ASSISTANT_ROUTES = new Set<string>([
  '/interpret',
  '/generate',
  '/check',
  '/format',
  '/export',
]);

export function isProjectAssistantRoute(pathname: string): boolean {
  const cleanPath = (pathname || '/').trim().replace(/\/+$/, '') || '/';
  return PROJECT_ASSISTANT_ROUTES.has(cleanPath);
}

/**
 * 计算全局 AI 助手在不同页面下的默认 Tab：
 * - 项目主流程路由（/interpret, /generate, /check, /format, /export）且已选中项目 -> 'project'（当前项目顾问）
 * - 其余非项目系统页或未选中项目 -> 'system'（软件使用指南）
 */
export function resolveDefaultAssistantTab(
  pathname: string,
  hasCurrentProject: boolean,
): AssistantTabMode {
  return hasCurrentProject && isProjectAssistantRoute(pathname) ? 'project' : 'system';
}

export interface AssistantTabTransitionInput {
  currentTab: AssistantTabMode;
  prevPathname: string;
  nextPathname: string;
  prevHasProject: boolean;
  nextHasProject: boolean;
  userManuallySelected: boolean;
}

export interface AssistantTabTransitionResult {
  tab: AssistantTabMode;
  userManuallySelected: boolean;
}

/**
 * 路由或项目选中态变化时的智能 Tab 跟随规则：
 * - 跨大类路由切换（项目主流程 <-> 非项目系统页）：智能跟随目标页面默认 Tab 并清除旧页面的手动锁定；
 * - 同大类路由内切换：保留用户主动点击的 Tab；若尚未手动干预，则随项目选中态自动对齐。
 */
export function resolveAssistantTabOnContextChange(
  input: AssistantTabTransitionInput,
): AssistantTabTransitionResult {
  const prevIsProjectRoute = isProjectAssistantRoute(input.prevPathname);
  const nextIsProjectRoute = isProjectAssistantRoute(input.nextPathname);
  const nextDefault = resolveDefaultAssistantTab(input.nextPathname, input.nextHasProject);

  if (prevIsProjectRoute !== nextIsProjectRoute) {
    return {
      tab: nextDefault,
      userManuallySelected: false,
    };
  }

  if (input.userManuallySelected) {
    return {
      tab: input.currentTab,
      userManuallySelected: true,
    };
  }

  if (input.prevHasProject !== input.nextHasProject) {
    return {
      tab: nextDefault,
      userManuallySelected: false,
    };
  }

  return {
    tab: input.currentTab,
    userManuallySelected: false,
  };
}

export interface AssistantOutlineNodeLike {
  id?: string;
  title?: string;
  level?: number;
  chapter_type?: string;
  description?: string;
  target_words?: number;
  page_target?: number;
  format_locked?: boolean;
  is_volume?: boolean;
  attachment_code?: string;
  score_mapping?: unknown[];
  req_mapping?: unknown[];
  children?: AssistantOutlineNodeLike[];
}

/**
 * 序列化实时大纲节点树供项目顾问使用：完整保留 1~4 级节点的溯源与生成依据属性
 *（id, title, level, chapter_type, description, target_words, format_locked, is_volume,
 *  attachment_code, score_mapping, req_mapping, children），确保不丢失任何评分或格式依据。
 */
export function serializeOutlineNodesForAssistant(
  nodes: readonly AssistantOutlineNodeLike[] | null | undefined,
): Array<Record<string, unknown>> {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const walk = (list: readonly AssistantOutlineNodeLike[]): Array<Record<string, unknown>> =>
    list.map((raw) => {
      const node = raw as AssistantOutlineNodeLike & Record<string, unknown>;
      const item: Record<string, unknown> = {
        id: String(node.id ?? ''),
        title: String(node.title ?? ''),
        level: typeof node.level === 'number' && Number.isFinite(node.level) ? node.level : 1,
        children: Array.isArray(node.children) ? walk(node.children) : [],
      };
      if (typeof node.chapter_type === 'string' && node.chapter_type.trim()) {
        item.chapter_type = node.chapter_type.trim();
      }
      if (typeof node.description === 'string' && node.description.trim()) {
        item.description = node.description.trim();
      }
      if (typeof node.target_words === 'number' && Number.isFinite(node.target_words)) {
        item.target_words = node.target_words;
      }
      if (typeof node.page_target === 'number' && Number.isFinite(node.page_target)) {
        item.page_target = node.page_target;
      }
      if (typeof node.format_locked === 'boolean') {
        item.format_locked = node.format_locked;
      }
      if (typeof node.is_volume === 'boolean') {
        item.is_volume = node.is_volume;
      }
      if (typeof node.attachment_code === 'string' && node.attachment_code.trim()) {
        item.attachment_code = node.attachment_code.trim();
      }
      if (Array.isArray(node.score_mapping) && node.score_mapping.length > 0) {
        item.score_mapping = node.score_mapping;
      }
      if (Array.isArray(node.req_mapping) && node.req_mapping.length > 0) {
        item.req_mapping = node.req_mapping;
      }
      return item;
    });
  return walk(nodes);
}

export function getProjectStageBadge(
  pathname: string,
  context: {
    stage?: 'interpret' | 'outline' | 'content' | 'other';
    tab?: string;
    activeChapterTitle?: string;
    selectedSubNodeCount?: number;
  } = {},
): { stage: 'interpret' | 'outline' | 'content' | 'check' | 'other'; label: string } {
  const cleanPath = (pathname || '/').trim().replace(/\/+$/, '') || '/';
  const selectedCount =
    typeof context.selectedSubNodeCount === 'number' && context.selectedSubNodeCount > 0
      ? Math.floor(context.selectedSubNodeCount)
      : 0;
  if (cleanPath === '/interpret') {
    return { stage: 'interpret', label: '招标文件解读' };
  }
  if (cleanPath === '/generate') {
    if (context.stage === 'content' || context.tab === 'generate' || context.tab === 'supplement') {
      const chTitle = (context.activeChapterTitle || '').trim();
      const baseLabel = chTitle ? `正文《${chTitle}》` : '正文编写与对标';
      return {
        stage: 'content',
        label: selectedCount > 0 ? `${baseLabel}（左侧已选 ${selectedCount} 节）` : baseLabel,
      };
    }
    return { stage: 'outline', label: '标书目录编排' };
  }
  if (cleanPath === '/check') {
    return { stage: 'check', label: '合规审查复核' };
  }
  if (cleanPath === '/format') {
    return { stage: 'check', label: '排版格式核对' };
  }
  if (cleanPath === '/export') {
    return { stage: 'check', label: '导出终审核对' };
  }
  return { stage: 'other', label: '全项目综合顾问' };
}

export function formatProjectLiveContextStatus(
  projectName: string,
  stageLabel: string,
): string {
  const cleanName = (projectName || '').trim();
  const projectPart = cleanName ? `《${cleanName}》` : '当前项目';
  const cleanStage = (stageLabel || '').trim();
  return cleanStage ? `${projectPart} · ${cleanStage}` : projectPart;
}

export function getProjectStageStarterQuestions(
  pathname: string,
  context: {
    stage?: 'interpret' | 'outline' | 'content' | 'other';
    tab?: string;
    activeChapterTitle?: string;
    selectedSubNodeCount?: number;
  } = {},
): string[] {
  const badge = getProjectStageBadge(pathname, context);
  const selectedCount =
    typeof context.selectedSubNodeCount === 'number' && context.selectedSubNodeCount > 0
      ? Math.floor(context.selectedSubNodeCount)
      : 0;
  if (badge.stage === 'interpret') {
    return [
      '这份标书的核心废标红线和高分胜负手有哪些？',
      '为什么某条条款被标为风险点，怎么应答最稳妥？',
      '帮我核对投标保证金、工期与质保付款的具体规定',
      '技术与商务评分权重怎么分配？哪些加分项最容易拉开差距？',
    ];
  }
  if (badge.stage === 'outline') {
    return [
      '为什么大纲要这样划分章节？各章对应哪些得分点？',
      '某几个小节名称为什么叫这个？合并或调整会不会丢分？',
      '对照招标文件要求，当前大纲还有没有遗漏或可加分之处？',
      '哪些格式锁定章节或 ★/▲ 实质性条款必须按标书原样保留？',
    ];
  }
  if (badge.stage === 'content') {
    if (selectedCount > 0) {
      return [
        '左侧勾选的小节是否满足标书评分要求，哪里还显空洞？',
        '为什么这几个小节要这样命名？分别对应哪些得分点或需求？',
        '为什么这节会有【待补】项？需要准备什么材料支撑？',
        '帮我结合标书采购需求构思这一节的亮点写法或量化对比表',
      ];
    }
    return [
      '当前章节（或选中小节）是否满足标书评分要求，哪里还显空洞？',
      '为什么这一章要分成这些小节？各小节命名和评分依据是什么？',
      '为什么这节会有【待补】项？需要准备什么材料支撑？',
      '帮我结合标书采购需求构思这一节的亮点写法或量化对比表',
    ];
  }
  if (badge.stage === 'check') {
    return [
      '这些偏离或风险项在标书哪一页怎么规定的，该如何修改？',
      '废标自查与资格审查还有哪些必须核销的关键红线？',
      '导出前在分册装订、盖章签署和暗标格式上要注意什么？',
      '对照评分细则，交标前还有哪些可快速提分的补强建议？',
    ];
  }
  return [
    '帮我速览当前项目的招标核心要求、高分胜负手和废标红线',
    '当前大纲为什么这样划分章节？各章对应哪些得分点？',
    '针对当前项目，需要提前准备哪些关键证照、业绩和【待补】素材？',
    '这份标书在工期、质保、付款和暗标格式上有哪些容易踩坑的规定？',
  ];
}

export function formatCitationLocation(cit: ProjectAssistantCitation): string {
  const docName = (cit.file_name || cit.section_or_doc || '').trim() || '招标文件原文';
  const parts = [docName];
  if (typeof cit.page === 'number' && Number.isFinite(cit.page) && cit.page > 0) {
    parts.push(`第 ${Math.floor(cit.page)} 页`);
  }
  if (typeof cit.line_start === 'number' && Number.isFinite(cit.line_start) && cit.line_start > 0) {
    parts.push(`第 ${Math.floor(cit.line_start)} 行`);
  }
  return parts.join(' · ');
}

export function parseAssistantInline(text: string): AssistantInlineToken[] {
  const input = text || '';
  if (!input) return [];

  const tokens: AssistantInlineToken[] = [];
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(input)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: input.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
      tokens.push({ type: 'code', value: raw.slice(1, -1) });
    } else if (raw.startsWith('**') && raw.endsWith('**') && raw.length >= 4) {
      tokens.push({ type: 'bold', value: raw.slice(2, -2) });
    } else {
      tokens.push({ type: 'text', value: raw });
    }
    lastIndex = match.index + raw.length;
  }

  if (lastIndex < input.length) {
    tokens.push({ type: 'text', value: input.slice(lastIndex) });
  }
  return tokens;
}

const UL_LINE_RE = /^\s*[-*•]\s+(.+)$/;
const OL_LINE_RE = /^\s*(?:\d+[.)]\s+|\d+、\s*)(.+)$/;

export function parseAssistantBlocks(text: string): AssistantTextBlock[] {
  const normalized = (text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const blocks: AssistantTextBlock[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      // 空行作为段落分隔：下一次推送内容时不再并入前一个 paragraph
      if (blocks.length > 0 && blocks[blocks.length - 1].type === 'paragraph') {
        blocks.push({ type: 'paragraph', lines: [] });
      }
      continue;
    }

    const ulMatch = UL_LINE_RE.exec(rawLine);
    if (ulMatch) {
      const last = blocks[blocks.length - 1];
      if (last && last.type === 'ul') {
        last.items.push(parseAssistantInline(ulMatch[1].trim()));
      } else {
        blocks.push({ type: 'ul', items: [parseAssistantInline(ulMatch[1].trim())] });
      }
      continue;
    }

    const olMatch = OL_LINE_RE.exec(rawLine);
    if (olMatch) {
      const last = blocks[blocks.length - 1];
      if (last && last.type === 'ol') {
        last.items.push(parseAssistantInline(olMatch[1].trim()));
      } else {
        blocks.push({ type: 'ol', items: [parseAssistantInline(olMatch[1].trim())] });
      }
      continue;
    }

    const parsedLine = parseAssistantInline(trimmed);
    const last = blocks[blocks.length - 1];
    if (last && last.type === 'paragraph') {
      last.lines.push(parsedLine);
    } else {
      blocks.push({ type: 'paragraph', lines: [parsedLine] });
    }
  }

  return blocks.filter((b) => (b.type === 'paragraph' ? b.lines.length > 0 : b.items.length > 0));
}

export function buildAssetPageUrl(
  apiBase: string,
  assetId: string,
  pageNo: number = 1,
  token?: string | null,
  cacheBust?: string | number,
): string {
  const safeBase = (apiBase || '/api').replace(/\/+$/, '');
  const safePage = Math.max(1, Math.floor(Number.isFinite(pageNo) ? pageNo : 1));
  const query = new URLSearchParams();
  if (token) {
    query.set('token', token);
  }
  if (cacheBust !== undefined && cacheBust !== null && String(cacheBust).trim() !== '') {
    query.set('v', String(cacheBust));
  }
  const qs = query.toString();
  return `${safeBase}/company/assets/${encodeURIComponent(assetId)}/pages/${safePage}${qs ? `?${qs}` : ''}`;
}

export function validateCustomSlotKey(raw: string): { valid: boolean; normalized: string; error?: string } {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return { valid: false, normalized: '', error: '请输入自定义分类标识' };
  }
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: '分类标识需为 2-64 位小写字母/数字/下划线/连字符，且以字母或数字开头',
    };
  }
  return { valid: true, normalized };
}

export function buildCertTag(slotKey: string, caption?: string): string {
  const cleanKey = slotKey.trim();
  const cleanCaption = (caption || '').trim();
  if (cleanCaption) {
    return `[[证照:${cleanKey}|${cleanCaption}]]`;
  }
  return `[[证照:${cleanKey}]]`;
}

export function isMaskedSensitiveValue(value?: string | null): boolean {
  if (!value) return false;
  return /\*{3,}/.test(value);
}

// 本身没有有效期概念的证照分类：留空属正常情况，不提示「未填有效期」
// （身份证有效期印在国徽面，故人像面不跟踪；股东证明、其他证照内容混杂，同样不跟踪）
const EXPIRY_UNTRACKED_SLOT_KEYS = new Set([
  'bank_permit',
  'legal_rep_id_front',
  'authorized_rep_id_front',
  'shareholder_id',
  'credit_report',
  'audit_report',
  'tax_social_proof',
  'other_cert',
]);

/** 该分类证照是否应填写有效期（留空时提示「未填有效期」并默认展开有效期字段）。 */
export function isExpiryTrackedSlot(slotKey?: string | null): boolean {
  return !EXPIRY_UNTRACKED_SLOT_KEYS.has((slotKey || '').trim().toLowerCase());
}

export function computeExpiryStatusFromDate(
  expiresAt?: string | null,
  now: Date = new Date(),
): { status: ExpiryStatus; daysRemaining: number | null } {
  const raw = (expiresAt || '').trim();
  // 留空表示未填写有效期，不等同于长期有效（与后端 compute_expiry_status 保持一致）
  if (!raw) {
    return { status: 'unset', daysRemaining: null };
  }
  if (raw === '长期' || raw === '长期有效') {
    return { status: 'permanent', daysRemaining: null };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) {
    return { status: 'valid', daysRemaining: null };
  }
  const target = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const diffDays = Math.floor((target - todayUtc) / 86400000);
  if (diffDays < 0) {
    return { status: 'expired', daysRemaining: diffDays };
  }
  if (diffDays <= 30) {
    return { status: 'expiring_soon', daysRemaining: diffDays };
  }
  return { status: 'valid', daysRemaining: diffDays };
}

export function formatExpiryMeta(
  expiryStatus?: ExpiryStatus | string | null,
  expiresAt?: string | null,
  daysRemaining?: number | null,
): {
  status: ExpiryStatus;
  label: string;
  tone: Tone;
} {
  let status: ExpiryStatus;
  let days = typeof daysRemaining === 'number' && Number.isFinite(daysRemaining) ? daysRemaining : null;

  if (
    expiryStatus === 'valid' ||
    expiryStatus === 'expiring_soon' ||
    expiryStatus === 'expired' ||
    expiryStatus === 'permanent' ||
    expiryStatus === 'unset'
  ) {
    status = expiryStatus;
  } else {
    const computed = computeExpiryStatusFromDate(expiresAt);
    status = computed.status;
    if (days === null) days = computed.daysRemaining;
  }

  if (status === 'expired') {
    const overdue = days !== null && days < 0 ? `已过期 ${Math.abs(days)} 天` : '已过期';
    return { status, label: overdue, tone: 'danger' };
  }
  if (status === 'expiring_soon') {
    const remain = days !== null && days >= 0 ? `剩余 ${days} 天` : '即将到期';
    return { status, label: remain, tone: 'warning' };
  }
  if (status === 'permanent') {
    return { status, label: '长期有效', tone: 'neutral' };
  }
  if (status === 'unset') {
    return { status, label: '未填有效期', tone: 'warning' };
  }
  return {
    status,
    label: expiresAt ? `有效期至 ${expiresAt}` : '有效',
    tone: 'success',
  };
}

const BACKEND_SLOT_CATEGORY_LABELS: Record<string, string> = {
  basic: '基础核心证照',
  identity: '身份敏感原件',
  cert: '体系与行业资质',
  finance: '信用财务与完税',
  other: '其他证照',
};

export function validatePdfPageRangeInput(raw: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return { valid: true, normalized: '' };
  }
  const normalized = trimmed
    .replace(/[，、；;]/g, ',')
    .replace(/[～~—–至]/g, '-')
    .replace(/\s+/g, '');
  const tokens = normalized.split(',').filter(Boolean);
  if (tokens.length === 0) {
    return { valid: true, normalized: '' };
  }
  for (const tok of tokens) {
    if (tok.includes('-')) {
      const parts = tok.split('-');
      if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) {
        return {
          valid: false,
          normalized,
          error: `页码范围格式无效（「${tok}」），请按如 1-8 或 1-6,38-40 填写`,
        };
      }
      const start = Number(parts[0]);
      const end = Number(parts[1]);
      if (start < 1 || end < 1) {
        return { valid: false, normalized, error: `页码必须从 1 开始（「${tok}」无效）` };
      }
      if (start > end) {
        return { valid: false, normalized, error: `起始页不能大于结束页（「${tok}」无效）` };
      }
    } else if (!/^\d+$/.test(tok) || Number(tok) < 1) {
      return {
        valid: false,
        normalized,
        error: `页码格式无效（「${tok}」），请按如 1-8 或 1-6,38-40 填写`,
      };
    }
  }
  return { valid: true, normalized: tokens.join(',') };
}

export function getSlotMaxPdfPages(slot?: Partial<AssetSlotMeta> | null): number {
  if (typeof slot?.max_pdf_pages === 'number' && Number.isFinite(slot.max_pdf_pages) && slot.max_pdf_pages > 0) {
    return Math.floor(slot.max_pdf_pages);
  }
  const key = (slot?.slot_key || '').trim().toLowerCase();
  if (key === 'audit_report') return 80;
  if (key === 'qualification_cert' || key === 'tax_social_proof' || key === 'other_cert') return 40;
  return 20;
}

export function normalizeAssetSlotMeta(raw: Record<string, unknown>): AssetSlotMeta | null {
  const slotKey = String(raw.slot_key ?? raw.key ?? '').trim();
  if (!slotKey) return null;
  const fallback = FALLBACK_STANDARD_ASSET_SLOTS.find((s) => s.slot_key === slotKey);
  const label = String(raw.label ?? raw.name ?? fallback?.label ?? slotKey).trim();
  const sensitive = Boolean(raw.sensitive ?? raw.is_sensitive ?? fallback?.sensitive ?? false);
  const multiAllowed = Boolean(
    raw.multi_allowed ?? raw.allow_multiple ?? raw.multiple ?? fallback?.multi_allowed ?? false,
  );
  const rawCategory = String(raw.category ?? '').trim();
  const mappedCategory =
    slotKey === 'other_cert' && rawCategory === 'cert'
      ? '其他证照'
      : BACKEND_SLOT_CATEGORY_LABELS[rawCategory.toLowerCase()] || rawCategory;
  const category = mappedCategory || fallback?.category || (sensitive ? '身份敏感原件' : '其他证照');
  const description = String(raw.description ?? fallback?.description ?? '').trim();
  const rawMaxPages = Number(raw.max_pdf_pages);
  const maxPdfPages =
    Number.isFinite(rawMaxPages) && rawMaxPages > 0
      ? Math.floor(rawMaxPages)
      : fallback?.max_pdf_pages ?? getSlotMaxPdfPages({ slot_key: slotKey });

  return {
    slot_key: slotKey,
    label,
    category,
    sensitive,
    multi_allowed: multiAllowed,
    description,
    max_pdf_pages: maxPdfPages,
  };
}

export function normalizePlaceholderSpec(raw: Record<string, unknown>): PlaceholderSpec | null {
  const rawToken = String(raw.token ?? raw.placeholder ?? '').trim();
  const rawKey = String(raw.key ?? raw.field ?? '').trim();
  const token = rawToken || (rawKey ? `{{${rawKey}}}` : '');
  const key = rawKey || token.replace(/^\{\{|\}\}$/g, '').trim();
  if (!token || !key) return null;

  const fallback = FALLBACK_PLACEHOLDER_SPECS.find((p) => p.token === token || p.key === key);
  const sensitive = Boolean(raw.sensitive ?? raw.is_sensitive ?? fallback?.sensitive ?? false);
  const rawGroup = String(raw.group ?? raw.category ?? fallback?.group ?? (sensitive ? 'sensitive' : 'basic'))
    .trim()
    .toLowerCase();
  let group: PlaceholderSpec['group'] = 'basic';
  if (rawGroup === 'bank') {
    group = 'bank';
  } else if (rawGroup === 'rep' || rawGroup === 'reps') {
    group = 'reps';
  } else if (rawGroup === 'sensitive' || rawGroup === 'table') {
    group = 'sensitive';
  } else {
    group = 'basic';
  }

  return {
    key,
    token,
    label: String(raw.label ?? raw.name ?? fallback?.label ?? key).trim(),
    group,
    sensitive,
    field: fallback?.field,
    description: String(raw.description ?? fallback?.description ?? '').trim() || undefined,
  };
}

export function normalizeAdvisorExamples(raw: unknown): AdvisorExampleItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return FALLBACK_ADVISOR_EXAMPLES;
  }
  const items: AdvisorExampleItem[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim()) {
      items.push({ label: entry.trim(), query: entry.trim() });
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      const query = String(obj.query ?? obj.text ?? obj.label ?? '').trim();
      const label = String(obj.label ?? obj.title ?? query).trim();
      if (query) {
        items.push({ label, query });
      }
    }
  }
  return items.length > 0 ? items : FALLBACK_ADVISOR_EXAMPLES;
}

export function extractProfileFromResponse(data: unknown): CompanyProfile | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  if (obj.profile && typeof obj.profile === 'object') {
    return obj.profile as CompanyProfile;
  }
  if (typeof obj.id === 'string' && typeof obj.name === 'string') {
    return obj as unknown as CompanyProfile;
  }
  return null;
}

export function hasCompanyPermission(
  user: PermissionUserLike | null | undefined,
  authRequired: boolean,
  perm: 'company.read' | 'company.write' | 'company.sensitive',
): boolean {
  return hasPermission(user, perm, authRequired);
}

export function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
