export type KnowledgeTab = 'kb' | 'profile' | 'assets' | 'advisor';

export type ExpiryStatus = 'valid' | 'expiring_soon' | 'expired' | 'permanent';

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
}

export interface AssetSlotMeta {
  slot_key: string;
  label: string;
  category: string;
  sensitive: boolean;
  multi_allowed: boolean;
  description: string;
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

export interface LocalFileProbeMeta {
  filename: string;
  file_ext: string;
  file_size: number;
  is_scanned_hint: boolean | null;
}

export interface ParsedKnowledgeQuery {
  tab: KnowledgeTab;
  slot: string;
  section: string;
  suggestKb: string;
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
  },
  {
    slot_key: 'credit_report',
    label: '信用记录截图',
    category: '信用财务与完税',
    sensitive: false,
    multi_allowed: true,
    description: '信用中国、中国政府采购网等无失信/重大违法记录查询截图',
  },
  {
    slot_key: 'audit_report',
    label: '财务审计关键页',
    category: '信用财务与完税',
    sensitive: false,
    multi_allowed: true,
    description: '近三年审计报告正文及三表关键盖章页（单份建议 ≤ 20 页）',
  },
  {
    slot_key: 'tax_social_proof',
    label: '完税与社保证明',
    category: '信用财务与完税',
    sensitive: false,
    multi_allowed: true,
    description: '近期依法缴纳税收和社会保障资金的电子缴款凭证/证明',
  },
  {
    slot_key: 'other_cert',
    label: '其他证照原件',
    category: '其他证照',
    sensitive: false,
    multi_allowed: true,
    description: '软件著作权、专利证书、授权书、获奖证书等其他扫描原件',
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

const VALID_KNOWLEDGE_TABS = new Set<KnowledgeTab>(['kb', 'profile', 'assets', 'advisor']);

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

  return {
    tab,
    slot: (params.get('slot') || '').trim(),
    section: (params.get('section') || '').trim().toLowerCase(),
    suggestKb: (params.get('suggest_kb') || '').trim(),
  };
}

export function buildKnowledgeUrl(options: {
  tab: KnowledgeTab;
  slot?: string;
  section?: string;
  suggestKb?: string;
}): string {
  const params = new URLSearchParams();
  params.set('tab', options.tab);
  if (options.slot?.trim()) {
    params.set('slot', options.slot.trim());
  }
  if (options.section?.trim()) {
    params.set('section', options.section.trim());
  }
  if (options.suggestKb?.trim()) {
    params.set('suggest_kb', options.suggestKb.trim());
  }
  return `/knowledge?${params.toString()}`;
}

const IMAGE_PROBE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff', '.heic']);
const EDITABLE_DOC_EXTS = new Set(['.docx', '.doc', '.txt', '.md', '.markdown', '.html', '.htm', '.xlsx', '.xls', '.csv', '.pptx', '.ppt']);
const SCAN_FILENAME_RE = /(扫描|复印|复印件|拍照|照片|原件|正反面|人像面|国徽面|截图|彩扫|盖章版|盖章件)/i;

/**
 * 仅从本地 File 对象提取文件名、扩展名与大小等元数据，绝不读取文件内容字节。
 */
export function extractLocalFileProbeMeta(file: {
  name: string;
  size?: number;
  type?: string;
}): LocalFileProbeMeta {
  const filename = String(file.name || '').trim();
  const dotIdx = filename.lastIndexOf('.');
  const file_ext = dotIdx > 0 ? filename.slice(dotIdx).toLowerCase() : '';
  const rawSize = typeof file.size === 'number' && Number.isFinite(file.size) ? Math.max(0, Math.floor(file.size)) : 0;

  let is_scanned_hint: boolean | null = null;
  if (IMAGE_PROBE_EXTS.has(file_ext)) {
    is_scanned_hint = true;
  } else if (EDITABLE_DOC_EXTS.has(file_ext)) {
    is_scanned_hint = false;
  } else if (SCAN_FILENAME_RE.test(filename)) {
    is_scanned_hint = true;
  }

  return {
    filename,
    file_ext,
    file_size: rawSize,
    is_scanned_hint,
  };
}

const ALLOWED_ROUTE_PREFIXES = ['/knowledge', '/interpret', '/generate', '/export', '/check', '/format', '/settings'];

export function normalizeAdvisorActionRoute(
  rawRoute?: string | null,
  item?: Partial<Pick<PlacementAdviseItem, 'target_zone' | 'slot_key' | 'recommended_kb_name' | 'subject'>>,
): string {
  const trimmed = (rawRoute || '').trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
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
    return { valid: false, normalized: '', error: '请输入自定义槽位标识' };
  }
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: '槽位标识需为 2-64 位小写字母/数字/下划线/连字符，且以字母或数字开头',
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

export function computeExpiryStatusFromDate(
  expiresAt?: string | null,
  now: Date = new Date(),
): { status: ExpiryStatus; daysRemaining: number | null } {
  const raw = (expiresAt || '').trim();
  if (!raw || raw === '长期' || raw === '长期有效') {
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
  badgeClass: string;
} {
  let status: ExpiryStatus;
  let days = typeof daysRemaining === 'number' && Number.isFinite(daysRemaining) ? daysRemaining : null;

  if (
    expiryStatus === 'valid' ||
    expiryStatus === 'expiring_soon' ||
    expiryStatus === 'expired' ||
    expiryStatus === 'permanent'
  ) {
    status = expiryStatus;
  } else {
    const computed = computeExpiryStatusFromDate(expiresAt);
    status = computed.status;
    if (days === null) days = computed.daysRemaining;
  }

  if (status === 'expired') {
    const overdue = days !== null && days < 0 ? `已过期 ${Math.abs(days)} 天` : '已过期';
    return { status, label: overdue, badgeClass: 'bm-badge-danger' };
  }
  if (status === 'expiring_soon') {
    const remain = days !== null && days >= 0 ? `剩余 ${days} 天` : '即将到期';
    return { status, label: remain, badgeClass: 'bm-badge-warning' };
  }
  if (status === 'permanent') {
    return { status, label: '长期有效', badgeClass: 'bm-badge-neutral' };
  }
  return {
    status,
    label: expiresAt ? `有效期至 ${expiresAt}` : '有效',
    badgeClass: 'bm-badge-success',
  };
}

const BACKEND_SLOT_CATEGORY_LABELS: Record<string, string> = {
  basic: '基础核心证照',
  identity: '身份敏感原件',
  cert: '体系与行业资质',
  finance: '信用财务与完税',
  other: '其他证照',
};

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

  return {
    slot_key: slotKey,
    label,
    category,
    sensitive,
    multi_allowed: multiAllowed,
    description,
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
  if (!authRequired) return true;
  if (!user) return false;
  if (String(user.role || '').toLowerCase() === 'admin') return true;
  if (Array.isArray(user.roles) && user.roles.some((r) => String(r?.name || '').toLowerCase() === 'admin')) {
    return true;
  }
  if (Array.isArray(user.permissions)) {
    return user.permissions.includes(perm) || user.permissions.includes('*');
  }
  return false;
}

export function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
