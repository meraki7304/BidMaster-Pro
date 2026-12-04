import axios from 'axios';

export type ConnectionMode = 'local' | 'remote';

export interface HealthCheckResponse {
  status: 'ok' | 'degraded' | string;
  app?: string;
  version?: string;
  db_ready: boolean;
  db_type?: 'sqlite' | 'postgresql' | string;
  auth_required?: boolean;
}

export interface BrowserUrls {
  local: string;
  lan: string[];
}

export interface BackendStatus {
  state: 'idle' | 'starting' | 'running' | 'external' | 'stopped' | 'error';
  mode: ConnectionMode;
  host?: '127.0.0.1' | '0.0.0.0' | string;
  allowLanAccess?: boolean;
  configuredPort?: number;
  port: number;
  portFallbackReason?: string | null;
  apiBase: string;
  webHosted?: boolean;
  lanAddresses?: string[];
  browserUrls?: BrowserUrls;
  pid: number | null;
  managed: boolean;
  source: 'bundled' | 'venv' | 'env-python' | 'system-python' | 'external' | 'remote' | 'none';
  health: HealthCheckResponse | null;
  error: string | null;
  recentLogs?: string[];
}

export interface DesktopConfig {
  mode: ConnectionMode;
  remoteApiUrl: string;
  localPort: number;
  activePort?: number;
  allowLanAccess?: boolean;
  listenHost?: '127.0.0.1' | '0.0.0.0' | string;
  portFallbackReason?: string | null;
  lanAddresses?: string[];
  browserUrls?: BrowserUrls;
  effectiveApiBase: string;
  backendStatus?: BackendStatus;
}

export interface SelectFileResult {
  canceled: boolean;
  filePaths: string[];
  filePath: string | null;
}

export interface WindowControlsAPI {
  minimize: () => Promise<{ success: boolean }>;
  toggleMaximize: () => Promise<{ isMaximized: boolean }>;
  close: () => Promise<{ success: boolean }>;
  isMaximized: () => Promise<boolean>;
  onMaximizedChange: (callback: (isMaximized: boolean) => void) => (() => void) | void;
}

export interface ElectronAPI {
  apiBase: string;
  platform?: string;
  getConfig: () => Promise<DesktopConfig>;
  saveConfig: (data: {
    mode: ConnectionMode;
    remoteApiUrl?: string;
    localPort?: number;
    allowLanAccess?: boolean;
  }) => Promise<DesktopConfig>;
  getBackendStatus: () => Promise<BackendStatus>;
  restartBackend: () => Promise<BackendStatus>;
  selectFile: (options?: Record<string, unknown>) => Promise<SelectFileResult>;
  openExternal?: (url: string) => Promise<{ success: boolean; error?: string }>;
  showDesktopNotification?: (payload: {
    title: string;
    body?: string;
    silent?: boolean;
  }) => Promise<{ success: boolean; error?: string }>;
  windowControls?: WindowControlsAPI;
  onMenuAction: (callback: (data: unknown) => void) => (() => void) | void;
}

declare global {
  interface Window {
    __BMP_API_BASE__?: string;
    electronAPI?: ElectronAPI;
  }
}

/** 判断当前是否运行在 Electron 桌面客户端环境中（否则为浏览器 Web 端） */
export function isElectronApp(): boolean {
  return typeof window !== 'undefined' && Boolean(window.electronAPI);
}

/** 获取 Electron 宿主平台（win32 / darwin / linux），浏览器端返回 null */
export function getDesktopPlatform(): string | null {
  if (typeof window === 'undefined' || !window.electronAPI) return null;
  return window.electronAPI.platform || null;
}

/** 是否需要渲染自定义右侧窗口控制按钮（仅 Electron 非 macOS 环境） */
export function shouldShowCustomWindowControls(): boolean {
  return isElectronApp() && Boolean(window.electronAPI?.windowControls) && getDesktopPlatform() !== 'darwin';
}

/** 规范化 API 基址：确保带协议前缀且以 /api 结尾（相对路径 /api 原样保留） */
export function normalizeApiBase(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return trimmed.replace(/\/+$/, '') || '/api';
  }
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const cleaned = withProto.replace(/\/+$/, '');
  return /\/api$/i.test(cleaned) ? cleaned : `${cleaned}/api`;
}

/** 判断 API 基址是否指向本机（相对路径 /api 或 localhost/127.0.0.1/::1） */
export function isLocalApiBase(base: string): boolean {
  if (!base || base.startsWith('/')) return true;
  try {
    const parsed = new URL(base);
    return ['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(parsed.hostname.toLowerCase());
  } catch {
    return true;
  }
}

/** 从 API 基址推断本地端口，默认 8000 */
export function inferLocalPortFromBase(base: string): number {
  try {
    const parsed = new URL(base);
    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        return portNum;
      }
    }
  } catch {
    // 忽略相对路径 /api
  }
  return 8000;
}

/** 将后端 db_type 转为展示文案 */
export function formatDbType(dbType?: string): string {
  if (!dbType) return 'SQLite';
  const normalized = dbType.toLowerCase();
  if (normalized === 'sqlite' || normalized === 'sqlite3') return 'SQLite';
  if (normalized === 'postgresql' || normalized === 'postgres') return 'PostgreSQL';
  return dbType;
}

export function getValidStoredToken(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem('bidmaster_token');
    if (!raw || raw === 'null' || raw === 'undefined') return null;
    return raw;
  } catch {
    return null;
  }
}

export interface AgentDisabledNotice {
  agent: string;
  detail: string;
}

const apiBaseListeners = new Set<(nextBase: string) => void>();
const agentDisabledListeners = new Set<(notice: AgentDisabledNotice) => void>();
let unauthorizedHandler: (() => void) | null = null;

export function subscribeApiBase(listener: (nextBase: string) => void): () => void {
  apiBaseListeners.add(listener);
  return () => {
    apiBaseListeners.delete(listener);
  };
}

export function subscribeAgentDisabled(listener: (notice: AgentDisabledNotice) => void): () => void {
  agentDisabledListeners.add(listener);
  return () => {
    agentDisabledListeners.delete(listener);
  };
}

function emitAgentDisabledNotice(notice: AgentDisabledNotice): void {
  agentDisabledListeners.forEach((listener) => {
    try {
      listener(notice);
    } catch {
      // 忽略单个监听异常
    }
  });
}

export function registerUnauthorizedHandler(handler: () => void): void {
  unauthorizedHandler = handler;
}

// API 基址解析策略：
// 1) Electron 桌面端：读取 preload 注入的 window.__BMP_API_BASE__（来自主进程 desktop-config.json，默认本地单机）
// 2) 浏览器 Web 端：始终连接当前同源服务端 '/api'（或构建期 VITE_API_BASE）
function resolveInitialApiBase(): string {
  if (isElectronApp()) {
    const injectedBase = (window.__BMP_API_BASE__ || '').trim();
    return injectedBase ? normalizeApiBase(injectedBase) : 'http://127.0.0.1:8000/api';
  }
  const envBase = (import.meta.env?.VITE_API_BASE as string | undefined)?.trim();
  if (envBase) {
    return normalizeApiBase(envBase);
  }
  return '/api';
}

export let API_BASE = resolveInitialApiBase();

const api = axios.create({
  baseURL: API_BASE,
  timeout: 120000,
  headers: {
    'Content-Type': 'application/json',
  },
});

export function getApiBase(): string {
  return API_BASE;
}

export function setApiBase(url: string): string {
  const normalized = normalizeApiBase(url) || '/api';
  const changed = API_BASE !== normalized;
  API_BASE = normalized;
  api.defaults.baseURL = normalized;
  if (changed) {
    apiBaseListeners.forEach((listener) => {
      try {
        listener(normalized);
      } catch {
        // 忽略单个监听异常
      }
    });
  }
  return normalized;
}

/** 探测指定（或当前）后端的 /api/health 状态 */
export async function checkHealth(targetApiBase?: string): Promise<HealthCheckResponse> {
  const base = targetApiBase ? normalizeApiBase(targetApiBase) : getApiBase();
  const res = await axios.get<HealthCheckResponse>(`${base}/health`, { timeout: 5000 });
  return res.data;
}

api.interceptors.request.use((config) => {
  const token = getValidStoredToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 409) {
      const data = error.response?.data as { code?: unknown; detail?: unknown; agent?: unknown } | undefined;
      if (data && typeof data === 'object' && data.code === 'AGENT_DISABLED') {
        const agent = String(data.agent || '');
        const rawDetail = typeof data.detail === 'string' && data.detail.trim()
          ? data.detail.trim()
          : `智能体${agent ? `（${agent}）` : ''}当前已停用`;
        emitAgentDisabledNotice({
          agent,
          detail: rawDetail,
        });
      }
    }
    if (error.response?.status === 401) {
      const requestUrl = String(error.config?.url || '');
      const isLoginRequest =
        requestUrl.includes('/auth/login') ||
        requestUrl.includes('/auth/feishu/exchange') ||
        requestUrl.includes('/auth/feishu/poll');
      if (!isLoginRequest) {
        localStorage.removeItem('bidmaster_token');
        localStorage.removeItem('bidmaster_user');
        const storeData = localStorage.getItem('bidmaster-app-store');
        if (storeData) {
          try {
            const parsed = JSON.parse(storeData);
            if (parsed?.state) {
              const cleanState = {
                ...parsed,
                state: { ...parsed.state, token: null, user: null, currentProjectId: null },
              };
              localStorage.setItem('bidmaster-app-store', JSON.stringify(cleanState));
            }
          } catch { /* ignore */ }
        }
        unauthorizedHandler?.();
        const currentHash = window.location.hash || '';
        const onLoginPage =
          window.location.pathname === '/login' ||
          currentHash === '#/login' ||
          currentHash.startsWith('#/login?');
        if (!onLoginPage) {
          // HashRouter 下用 hash 跳转；file:// 场景 pathname 跳转会落到文件系统根
          window.location.hash = '#/login';
        }
      }
    }
    return Promise.reject(error);
  }
);

export interface ProjectWorkflow {
  has_tender_doc: boolean;
  has_parsed_doc: boolean;
  interpret_completed: boolean;
  has_outline: boolean;
  total_chapters: number;
  generated_chapters: number;
  partial_chapters?: number;
  can_enter_generate: boolean;
  can_enter_export: boolean;
}

export interface CreateProjectResponse {
  project_id?: string;
  id?: string;
  name?: string;
  status?: string;
  created_at?: string;
  user_id?: string | null;
  owner_name?: string;
  owner_email?: string;
  workflow?: ProjectWorkflow;
}

export interface Project {
  id: string;
  name: string;
  status: string;
  created_at: string;
  updated_at?: string | null;
  user_id?: string | null;
  owner_name?: string;
  owner_email?: string;
  workflow?: ProjectWorkflow;
}

export interface TenderSourceRef {
  doc_id?: string;
  file_name?: string;
  page?: number | null;
  line_range?: [number, number] | null;
  quote?: string;
  verified?: boolean;
}

export interface InterpretDocumentItem {
  id: string;
  file_name: string;
  file_size: number;
  type: string;
  parsed: boolean;
  created_at: string;
  page_count?: number | null;
  page_estimated?: boolean;
  has_page_anchors?: boolean;
  char_count?: number;
  table_count?: number;
  section_count?: number;
}

export interface InterpretDocumentPreviewResponse {
  id?: string;
  file_name?: string;
  content?: string;
  parsed_content?: string;
  doc_metadata?: Record<string, unknown>;
  page_count?: number | null;
  page_estimated?: boolean;
  has_page_anchors?: boolean;
  total_length?: number;
}

export interface InterpretSectionItem {
  id?: string;
  title: string;
  level: number;
  doc_id?: string;
  file_name?: string;
  page_start?: number | null;
  page_end?: number | null;
}

export interface DocumentStructureFile {
  doc_id: string;
  file_name: string;
  page_count?: number | null;
  page_estimated?: boolean;
  has_page_anchors?: boolean;
  char_count?: number;
  table_count?: number;
  sections?: InterpretSectionItem[];
}

export interface DocumentStructureData {
  files: DocumentStructureFile[];
  total_files?: number;
  total_pages?: number;
  total_sections?: number;
}

export interface FormatSpecAttachment {
  code: string;
  name: string;
  full_title: string;
  volume?: string;
  chapter_type?: string;
}

export interface FormatSpecData {
  has_strict_format?: boolean;
  volumes?: string[];
  required_chapters?: string[];
  required_attachments?: FormatSpecAttachment[];
  format_tree?: Array<Record<string, unknown>>;
}

export interface TenderKeyPointsSummary {
  total_points: number;
  star_mandatory_count: number;
  triangle_important_count: number;
  disqualification_count: number;
  scoring_items_count: number;
  total_score: number;
  high_risk_count: number;
}

export interface MandatoryTechnicalPoint {
  id: string;
  clause_no: string;
  module: string;
  requirement: string;
  level: 'star' | 'triangle' | 'normal';
  marker: string;
  evidence_required: string;
  source_quote: string;
  source?: TenderSourceRef | null;
}

export interface QualificationRedlinePoint {
  id: string;
  clause_no: string;
  category: string;
  requirement: string;
  is_disqualification: boolean;
  evidence_required: string;
  consequence: string;
  source?: TenderSourceRef | null;
}

export interface ScoringKeyPoint {
  id: string;
  clause_no: string;
  category: string;
  item: string;
  score: number;
  full_score_criteria: string;
  evidence_or_focus: string;
  suggested_section: string;
  source?: TenderSourceRef | null;
}

export interface CommercialContractPoint {
  id: string;
  clause_no: string;
  topic: string;
  value: string;
  detail: string;
  is_redline: boolean;
  source?: TenderSourceRef | null;
}

export interface SubmissionFormatPoint {
  id: string;
  clause_no: string;
  topic: string;
  requirement: string;
  deadline_or_location: string;
  source?: TenderSourceRef | null;
}

export interface RiskClarificationPoint {
  id: string;
  clause_no: string;
  category: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  clause_content: string;
  analysis: string;
  action_suggestion: string;
  source?: TenderSourceRef | null;
}

export interface TenderKeyPoints {
  summary: TenderKeyPointsSummary;
  mandatory_technical: MandatoryTechnicalPoint[];
  qualification_redlines: QualificationRedlinePoint[];
  scoring_points: ScoringKeyPoint[];
  commercial_contract: CommercialContractPoint[];
  submission_format: SubmissionFormatPoint[];
  risk_clarification: RiskClarificationPoint[];
}

export interface ScoringMatrixRow {
  seq?: number | string;
  clause_no?: string;
  category?: string;
  item: string;
  score: number;
  criteria?: string;
  response_section?: string;
  evidence_or_focus?: string;
  status?: string;
  source?: TenderSourceRef | null;
}

export interface ScoringMatrixData {
  rows: ScoringMatrixRow[];
  total_score: number;
  category_scores: Record<string, number>;
  row_count?: number;
  source?: string;
}

export interface RiskAlertItem {
  id?: string;
  category?: string;
  title?: string;
  content?: string;
  clause_content?: string;
  location?: string;
  clause_no?: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | string;
  analysis?: string;
  legal_basis?: string;
  suggestion?: string;
  action_suggestion?: string;
  negotiation_points?: string;
  source?: TenderSourceRef | null;
}

export interface RiskAlertData {
  total_risks?: number;
  by_severity?: {
    critical?: number;
    high?: number;
    medium?: number;
    low?: number;
    [key: string]: number | undefined;
  };
  risks?: RiskAlertItem[];
  overall_risk_level?: 'critical' | 'high' | 'medium' | 'low' | string;
  actionable_recommendations?: string[];
  has_critical_risks?: boolean;
}

export interface InterpretResultData {
  dimensions?: Record<string, unknown>;
  key_points?: TenderKeyPoints | null;
  scoring_matrix?: ScoringMatrixData | null;
  risk_flags?: RiskAlertData | null;
  sections?: InterpretSectionItem[] | null;
  document_structure?: DocumentStructureData | null;
  format_spec?: FormatSpecData | null;
  [key: string]: unknown;
}

export interface InterpretResult {
  success: boolean;
  data?: InterpretResultData;
  error?: string;
  warnings?: string[];
}

export interface InterpretAnalysisPayload {
  dimensions: Record<string, unknown> | null;
  key_points?: TenderKeyPoints | null;
  scoring_matrix: ScoringMatrixData | null;
  risk_flags: RiskAlertData | null;
  sections: InterpretSectionItem[] | null;
  document_structure?: DocumentStructureData | null;
  format_spec?: FormatSpecData | null;
}

export interface InterpretAnalysisResponse {
  has_documents: boolean;
  has_parsed: boolean;
  has_analysis: boolean;
  analysis: InterpretAnalysisPayload | null;
  document_structure?: DocumentStructureData | null;
  format_spec?: FormatSpecData | null;
  parse_info: {
    text_length: number;
    doc_metadata: Record<string, unknown> | null;
    sections_count?: number;
  } | null;
  active_task?: BackgroundTaskResponse | null;
  latest_task?: TaskSummaryInfo | null;
}

export interface CheckReportSummary {
  total?: number;
  passed?: number;
  failed?: number;
  pending?: number;
  manual?: number;
  all_passed?: boolean;
  can_submit?: boolean;
  blocking_reasons?: string[];
  manual_confirm_required?: Array<Record<string, unknown> | string> | number;
  [key: string]: unknown;
}

export interface CheckReport {
  id: string;
  type: string;
  risk_level: string;
  summary: CheckReportSummary;
  created_at: string;
}

export interface OutlineNode {
  id: string;
  title: string;
  level: number;
  children: OutlineNode[];
  chapter_type?: 'business' | 'tech' | 'impl' | 'service' | 'deviation' | 'form' | 'pricing' | 'cover' | 'index' | string;
  is_volume?: boolean;
  format_locked?: boolean;
  score_mapping?: Array<string | { sp_id: string; score?: number }>;
  req_mapping?: Array<{ req_id: string; marker?: string; clause_no?: string }>;
  target_words?: number;
  page_target?: number;
  status?: 'pending' | 'generating' | 'done';
}

export interface OutlineCoverageSummary {
  unmapped_sp?: Array<string | Record<string, unknown>>;
  unmapped_req?: Array<string | Record<string, unknown>>;
  /** 未对应评分项的可读明细（新版后端返回；旧目录数据可能缺省） */
  unmapped_sp_items?: Array<{ sp_id: string; item?: string; score?: number | null }>;
  /** 未对应 ★/▲ 条款的可读明细（新版后端返回；旧目录数据可能缺省） */
  unmapped_req_items?: Array<{ req_id: string; marker?: string; clause_no?: string; requirement?: string }>;
  format_missing?: Array<string | Record<string, unknown>>;
}

export interface BidCoverConfig {
  project_name?: string;
  project_code?: string;
  lot_no?: string;
  bidder_name?: string;
  legal_rep?: string;
  authorized_rep?: string;
  bid_date?: string;
  copy_type?: '正本' | '副本' | string;
}

export interface ChapterExpandRequest {
  mode: 'expand' | 'polish' | 'condense' | 'quantify' | 'rewrite';
  selection?: string;
  instruction?: string;
  target_words?: number;
}

export interface ChapterExpandData {
  original: string;
  revised: string;
  word_count: number;
  applied?: boolean;
  mode?: string;
  changes_summary?: string;
}

export interface ChapterExpandResponse {
  success: boolean;
  data?: ChapterExpandData;
  error?: string;
  warnings?: string[];
  original?: string;
  revised?: string;
  word_count?: number;
  applied?: boolean;
}

export interface BackgroundTaskResponse {
  task_id: string;
  task_type?: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress?: number;
  progress_message?: string;
  cancel_allowed?: boolean;
  result?: unknown;
  error?: string | null;
  elapsed_seconds?: number;
  project_id?: string | null;
  meta?: Record<string, any>;
  created_at?: number;
}

export interface TaskSummaryInfo {
  task_id: string;
  task_type: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  progress_message: string;
  elapsed_seconds: number;
  project_id?: string | null;
  meta?: Record<string, any>;
  created_at?: number;
  success: boolean;
  error?: string | null;
  warnings?: string[];
  gate_blocked?: boolean;
  resume_stage?: string | null;
  errors?: unknown[];
  report_id?: string | null;
}

export interface TasksQueryResponse {
  active_tasks: BackgroundTaskResponse[];
  active_task: BackgroundTaskResponse | null;
  latest_task: TaskSummaryInfo | null;
  latest_by_type: Record<string, TaskSummaryInfo>;
}

export interface GateInfo {
  stage: string;
  label: string;
  status: 'pending' | 'confirmed' | 'blocked';
  items?: string[];
  order?: number;
  review?: { reviewer?: string; timestamp?: string; notes?: string };
}

export interface LoginUser {
  id: string;
  email: string;
  name: string;
  role: string;
  avatar: string | null;
  is_active?: boolean;
  has_password?: boolean;
  auth_providers?: string[];
  roles: Array<{ id: string; name: string; display_name: string }>;
  permissions?: string[];
}

export interface AuthProvidersResponse {
  auth_required: boolean;
  password_enabled: boolean;
  feishu_enabled: boolean;
  feishu_misconfigured?: boolean;
  session_ttl_seconds?: number;
}

export interface FeishuStartResponse {
  authorize_url: string;
  state: string;
  poll_secret?: string;
  expires_in: number;
}

export interface FeishuPollResponse {
  status: 'pending' | 'completed' | 'failed' | 'expired';
  detail?: string;
  token?: string;
  user?: LoginUser;
}

const VALIDATION_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  email: '邮箱',
  password: '密码',
  old_password: '原密码',
  new_password: '新密码',
  title: '标题',
  api_base: '接口地址',
  api_key: '密钥',
  model: '模型名称',
  provider: '模型平台',
  expires_at: '到期日期',
  query: '搜索词',
  project_id: '项目',
  chapter_id: '章节',
  file: '文件',
  url: '链接地址',
};

const TRACEBACK_MARK = /Traceback \(most recent call last\):/;
const TRACE_FRAME_LINE = /^\s*File "[^"]*", line \d+/;
// 服务器上的绝对文件路径（/Users/…/x.py、C:\…\x.py）；只认空白、引号、括号之后开头的，不动网址
const SERVER_PATH = /(?<=^|[\s"'(（])(?:[A-Za-z]:\\|\/)(?:[^\s"'\\/:]+[\\/])+[^\s"'\\/:]+\.\w+/g;
const ERROR_SUMMARY_MAX = 300;

/**
 * 后端错误文本的可读摘要：文本里带 Python 堆栈（Traceback 段落、File "…", line N 行）时，去掉堆栈与服务器上的
 * 文件路径，只留下人能读懂的说明，完整原文打到控制台便于排查。不带堆栈的普通错误说明原样返回。
 * 堆栈前面没有说明时，取堆栈最后一行的异常消息（去掉异常类型名）。
 */
export function summarizeErrorText(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  if (!TRACEBACK_MARK.test(text) && !text.split('\n').some((line) => TRACE_FRAME_LINE.test(line))) return text;
  let summary = text;
  const tracebackAt = summary.search(TRACEBACK_MARK);
  if (tracebackAt >= 0) {
    const lead = summary.slice(0, tracebackAt).trim();
    const traceLines = summary
      .slice(tracebackAt)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const lastLine = traceLines[traceLines.length - 1] || '';
    summary = lead || lastLine.replace(/^[\w.]+(?:Error|Exception|Warning)\s*:\s*/, '');
  }
  summary = summary
    .split('\n')
    .filter((line) => !TRACE_FRAME_LINE.test(line))
    .join('\n')
    .replace(SERVER_PATH, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (summary.length > ERROR_SUMMARY_MAX) summary = `${summary.slice(0, ERROR_SUMMARY_MAX).trimEnd()}…`;
  if (!summary) summary = '服务处理失败，请稍后重试';
  if (summary !== text) console.info('[错误原文]', text);
  return summary;
}

function translateRawErrorText(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (
    lower === 'network error' ||
    lower.includes('network error') ||
    lower.includes('failed to fetch') ||
    lower.includes('load failed') ||
    lower.includes('err_network') ||
    lower.includes('err_connection_refused') ||
    lower.includes('econnrefused')
  ) {
    return '无法连接到服务，请检查网络或确认本地服务已启动';
  }
  if (
    lower.includes('timeout') ||
    lower.includes('econnaborted') ||
    lower.includes('etimedout')
  ) {
    return '请求响应超时，请稍后重试';
  }
  if (/^request failed with status code \d+$/i.test(text)) {
    return '';
  }
  return summarizeErrorText(text);
}

function translateValidationItemMsg(rawMsg: string): string {
  const cleaned = rawMsg.replace(/^Value error,\s*/i, '').trim();
  const lower = cleaned.toLowerCase();
  if (lower === 'field required') return '为必填项';
  const minMatch = cleaned.match(/at least (\d+) characters?/i);
  if (minMatch) return `长度不能少于 ${minMatch[1]} 个字符`;
  const maxMatch = cleaned.match(/at most (\d+) characters?/i);
  if (maxMatch) return `长度不能超过 ${maxMatch[1]} 个字符`;
  if (lower.includes('valid email')) return '邮箱格式不正确';
  if (lower.includes('valid url') || lower.includes('valid http')) return '链接格式不正确';
  if (lower.includes('valid integer') || lower.includes('valid number')) return '请输入有效的数字';
  if (lower.includes('input should be')) return '填写格式不正确';
  return cleaned;
}

function formatValidationDetail(detail: unknown): string | null {
  if (typeof detail === 'string') {
    const translated = translateRawErrorText(detail);
    return translated || null;
  }
  if (Array.isArray(detail)) {
    const items: string[] = [];
    for (const entry of detail) {
      if (typeof entry === 'string' && entry.trim()) {
        items.push(entry.trim());
        continue;
      }
      if (entry && typeof entry === 'object') {
        const obj = entry as { loc?: unknown; msg?: unknown; message?: unknown };
        const rawMsg = typeof obj.msg === 'string'
          ? obj.msg
          : typeof obj.message === 'string'
            ? obj.message
            : '';
        if (!rawMsg.trim()) continue;
        const locArr = Array.isArray(obj.loc) ? obj.loc.map(String) : [];
        const fieldKey = [...locArr]
          .reverse()
          .find((part) => part !== 'body' && part !== 'query' && part !== 'path' && !/^\d+$/.test(part));
        const fieldLabel = fieldKey ? VALIDATION_FIELD_LABELS[fieldKey] || '' : '';
        const friendlyMsg = translateValidationItemMsg(rawMsg);
        items.push(fieldLabel ? `${fieldLabel}${friendlyMsg.startsWith('为') ? '' : '：'}${friendlyMsg}` : friendlyMsg);
      }
    }
    if (items.length > 0) {
      return Array.from(new Set(items)).slice(0, 3).join('；');
    }
    return '提交的信息格式有误，请检查填写内容后重试';
  }
  if (detail && typeof detail === 'object') {
    const obj = detail as { detail?: unknown; message?: unknown; error?: unknown };
    for (const candidate of [obj.detail, obj.message, obj.error]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return translateRawErrorText(candidate) || candidate.trim();
      }
    }
  }
  return null;
}

/** 判断错误信息是否与未配置或失效的 AI 模型密钥相关（便于展示前往模型配置的快捷按钮） */
export function isLlmConfigErrorMessage(msg?: string | null): boolean {
  if (!msg) return false;
  const text = String(msg);
  return /未配置.*(?:模型|密钥|key|api)|api[\s_-]*key|密钥(?:无效|错误|过期|缺失)|模型配置|鉴权失败|authentication/i.test(
    text,
  );
}

/** 从 axios 错误中提取后端返回的 detail（FastAPI HTTPException），并转译网络/超时/422 校验错误为简洁中文 */
export function getApiErrorMessage(e: unknown, fallback = '请求失败'): string {
  if (axios.isAxiosError(e)) {
    const data: unknown = e.response?.data;
    if (e.response?.status === 409 && data && typeof data === 'object' && (data as { code?: unknown }).code === 'AGENT_DISABLED') {
      const detail = String((data as { detail?: unknown }).detail || '对应智能体当前已停用');
      return `${detail}（可在「平台设置 → 智能体配置」重新启用）`;
    }
    const rawDetail =
      data && typeof data === 'object'
        ? (data as { detail?: unknown; error?: unknown; message?: unknown }).detail ??
          (data as { error?: unknown }).error ??
          (data as { message?: unknown }).message
        : typeof data === 'string' && data.trim() && !data.trim().startsWith('<')
          ? data.trim()
          : undefined;
    const formattedDetail = formatValidationDetail(rawDetail);
    if (formattedDetail) return formattedDetail;

    if (e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT') {
      return '请求响应超时，请稍后重试';
    }
    if (e.code === 'ERR_NETWORK' || (!e.response && e.message)) {
      const translated = translateRawErrorText(e.message || '');
      if (translated) return translated;
    }
    const status = e.response?.status;
    if (status === 401) return '登录状态已过期，请重新登录';
    if (status === 403) return '当前账号暂无此操作权限，请联系管理员';
    if (status === 404) return `${fallback}，目标资源不存在或已被移除`;
    if (status === 422) return '提交的参数格式有误，请检查填写内容后重试';
    if (status === 429) return '当前请求过于频繁，请稍后再试';
    if (status && status >= 500) return `${fallback}，服务暂时异常，请稍后重试`;
    if (status) return `${fallback}（状态码 ${status}）`;
    const translated = translateRawErrorText(e.message || '');
    if (translated) return translated;
  }
  if (e instanceof Error && e.message) {
    const translated = translateRawErrorText(e.message);
    if (translated) return translated;
  }
  return fallback;
}

export const authApi = {
  getProviders: () => api.get<AuthProvidersResponse>('/auth/providers'),
  login: (email: string, password: string) =>
    api.post<{ token: string; user: LoginUser }>('/auth/login', { email, password }),
  startFeishuLogin: (clientType: 'web' | 'desktop' = 'web') =>
    api.post<FeishuStartResponse>('/auth/feishu/start', { client_type: clientType }),
  exchangeFeishuTicket: (ticket: string) =>
    api.post<{ token: string; user: LoginUser }>('/auth/feishu/exchange', { ticket }),
  pollFeishuLogin: (state: string, pollSecret: string) =>
    api.post<FeishuPollResponse>('/auth/feishu/poll', { state, poll_secret: pollSecret }),
  me: () => api.get<LoginUser & { auth_required?: boolean }>('/auth/me'),
  logout: () => api.post('/auth/logout'),
  changePassword: (oldPassword: string, newPassword: string) =>
    api.put('/auth/change-password', {
      old_password: oldPassword,
      new_password: newPassword,
    }),
};

export const projectApi = {
  list: (scope?: 'mine' | 'all') =>
    api.get<{ projects: Project[] }>(
      scope && scope !== 'mine' ? `/projects/?scope=${encodeURIComponent(scope)}` : '/projects/',
    ),
  create: (name: string) => api.post<CreateProjectResponse>(`/projects/?name=${encodeURIComponent(name)}`),
  get: (id: string) => api.get<Project & { config?: unknown }>(`/projects/${id}`),
  updateStatus: (id: string, status: string) => api.patch(`/projects/${id}/status?status=${status}`),
  delete: (id: string) => api.delete(`/projects/${id}`),
  confirmGate: (id: string, stage: string) => api.post(`/projects/${id}/gate/${stage}`),
  listGates: (id: string) => api.get(`/projects/${id}/gate`),
};

export const tasksApi = {
  list: (params?: { project_id?: string; task_types?: string[]; projectless_only?: boolean }) =>
    api.get<TasksQueryResponse>('/tasks', {
      params: {
        project_id: params?.project_id || undefined,
        task_types: params?.task_types?.length ? params.task_types.join(',') : undefined,
        projectless_only: params?.projectless_only || undefined,
      },
    }),
  get: (taskId: string) => api.get<BackgroundTaskResponse>(`/tasks/${encodeURIComponent(taskId)}`),
  cancel: (taskId: string) =>
    api.post<{ task_id?: string; cancelled?: boolean; status?: string }>(`/tasks/${encodeURIComponent(taskId)}/cancel`),
};

export const interpretApi = {
  upload: (projectId: string, files: File[]) => {
    const formData = new FormData();
    for (const f of files) {
      formData.append('files', f);
    }
    return api.post(`/interpret/upload/${projectId}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  listDocuments: (projectId: string) =>
    api.get<{ documents: InterpretDocumentItem[] }>(`/interpret/documents/${projectId}`),
  getDocument: (
    documentId: string,
    params?: {
      page_start?: number;
      page_end?: number;
      paginate_fallback?: boolean;
    },
  ) =>
    api.get<InterpretDocumentPreviewResponse>(`/interpret/document/${documentId}`, {
      params: params
        ? {
            ...(typeof params.page_start === 'number' && params.page_start > 0
              ? { page_start: Math.floor(params.page_start) }
              : {}),
            ...(typeof params.page_end === 'number' && params.page_end > 0
              ? { page_end: Math.floor(params.page_end) }
              : {}),
            ...(params.paginate_fallback ? { paginate_fallback: true } : {}),
          }
        : undefined,
    }),
  deleteDocument: (documentId: string) =>
    api.delete<{ success: boolean; deleted_id?: string; tender_doc_id?: string | null }>(
      `/interpret/document/${encodeURIComponent(documentId)}`,
    ),
  getAnalysis: (projectId: string) => api.get<InterpretAnalysisResponse>(`/interpret/analysis/${projectId}`),
  // 解析/解读为后台任务：POST 立即返回 task_id，轮询 getTask 直到完成
  parse: (projectId: string) => api.post<{ task_id: string; task_type: string; already_running: boolean }>(`/interpret/parse/${projectId}`),
  interpret: (projectId: string, replace: boolean = false) =>
    api.post<{ task_id: string; task_type: string; already_running: boolean }>(
      `/interpret/interpret/${projectId}${replace ? '?replace=true' : ''}`,
    ),
  getTask: (taskId: string) => api.get<{
    task_id: string;
    task_type: string;
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
    progress: number;
    progress_message: string;
    result: unknown;
    error: string | null;
    elapsed_seconds: number;
  }>(`/interpret/task/${taskId}`),
  keyPoints: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post<{
      success?: boolean;
      data?: TenderKeyPoints;
      error?: string;
      warnings?: string[];
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
    }>(
      `/interpret/key-points/${projectId}`,
      {},
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  scoringMatrix: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post<{
      success?: boolean;
      data?: ScoringMatrixData;
      error?: string;
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
    }>(
      `/interpret/scoring-matrix/${projectId}`,
      {},
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  riskAlert: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post<{
      success?: boolean;
      data?: RiskAlertData;
      error?: string;
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
    }>(
      `/interpret/risk-alert/${projectId}`,
      {},
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  exportReport: (projectId: string, format: string = 'markdown') =>
    api.post(`/interpret/export/${projectId}?format=${encodeURIComponent(format)}`, null, { responseType: 'blob' }),
};

export interface RevisionHistoryItem {
  id: string;
  instruction: string;
  created_at: string;
}

export interface ChapterVersionItem {
  id: string;
  content: string;
  preview: string;
  word_count: number;
  source: 'ai_generate' | 'ai_rewrite' | 'manual_edit' | 'rollback_backup' | string;
  note: string;
  created_at: string;
}

export interface ChapterInfo {
  id: string;
  title: string;
  status: string;
  mode: string;
  word_count: number;
  sort_order: number;
  has_supplement?: boolean;
  revision_count?: number;
  version_count?: number;
}

export interface ChapterHints {
  scoring_points?: Array<{
    item: string;
    category?: string;
    score?: number;
    full_score_criteria?: string;
    clause_no?: string;
    evidence_or_focus?: string;
  }>;
  mandatory_params?: Array<{
    marker?: string;
    clause_no?: string;
    module?: string;
    requirement: string;
    evidence_required?: string;
  }>;
}

export const generateApi = {
  generateOutline: (
    projectId: string,
    mode: string = 'aligned',
    payload?: { mode?: string; feedback?: string; current_outline?: OutlineNode[] },
  ) =>
    payload
      ? api.post(`/generate/${projectId}/outline?mode=${mode}`, payload)
      : api.post(`/generate/${projectId}/outline?mode=${mode}`),
  // 保存用户在编辑器中修改后的大纲（增删改/重命名/调整属性）
  saveOutline: (projectId: string, nodes: OutlineNode[]) =>
    api.put(`/generate/${projectId}/outline`, { nodes }),
  getOutline: (projectId: string) =>
    api.get<{
      success: boolean;
      has_outline: boolean;
      outline: Record<string, unknown> | null;
      mode: string | null;
      updated_at?: string;
      score_coverage_result?: Record<string, unknown> | null;
      score_coverage_stale?: boolean;
    }>(`/generate/${projectId}/outline`),
  getTaskStatus: (taskId: string) =>
    api.get(`/generate/task/${taskId}`),
  listChapters: (projectId: string) => api.get<{ success: boolean; chapters: ChapterInfo[] }>(`/generate/${projectId}/chapters`),
  // 读取章节已生成正文、补充说明、多轮修改记忆、历史版本及关联招标要点（重开项目/切换章节自动回显）
  getChapterContent: (projectId: string, chapterId: string) =>
    api.get<{
      success: boolean;
      chapter: ChapterInfo & {
        content: string;
        supplement?: string;
        has_illustration?: boolean;
        chapter_hints?: ChapterHints;
        revision_history?: RevisionHistoryItem[];
        versions?: ChapterVersionItem[];
      };
    }>(`/generate/${projectId}/content/${chapterId}`),
  // 保存手动修改的章节正文或本章补充说明
  saveChapterContent: (
    projectId: string,
    chapterId: string,
    payload: { content?: string; supplement?: string },
  ) =>
    api.put<{
      success: boolean;
      chapter: ChapterInfo & {
        content: string;
        supplement?: string;
        has_illustration?: boolean;
        revision_history?: RevisionHistoryItem[];
        versions?: ChapterVersionItem[];
      };
    }>(`/generate/${projectId}/content/${chapterId}`, payload),
  // 删除单条章节历史修改建议约束
  deleteChapterRevision: (projectId: string, chapterId: string, revisionId: string) =>
    api.delete<{ success: boolean; revision_history: RevisionHistoryItem[] }>(
      `/generate/${projectId}/content/${chapterId}/revisions/${revisionId}`,
    ),
  // 清空章节全部历史修改建议约束
  clearChapterRevisions: (projectId: string, chapterId: string) =>
    api.delete<{ success: boolean; revision_history: RevisionHistoryItem[] }>(
      `/generate/${projectId}/content/${chapterId}/revisions`,
    ),
  // 一键回退章节正文至指定历史版本快照（回退前自动备份当前正文）
  restoreChapterVersion: (projectId: string, chapterId: string, versionId: string) =>
    api.post<{
      success: boolean;
      chapter: ChapterInfo & {
        content: string;
        supplement?: string;
        has_illustration?: boolean;
        revision_history?: RevisionHistoryItem[];
        versions?: ChapterVersionItem[];
      };
    }>(`/generate/${projectId}/content/${chapterId}/versions/${versionId}/restore`),
  generateChapter: (projectId: string, chapterId: string, mode: string = 'A') =>
    api.post(`/generate/${projectId}/content/${chapterId}?mode=${mode}`, {}, { timeout: 300000 }),
  streamChapter: (
    projectId: string,
    chapterId: string,
    mode: string = 'A',
    options?: {
      enableIllustration?: boolean;
      provider?: string;
      providerId?: string;
      model?: string;
      imageSize?: string;
      removeWatermark?: boolean;
      prompt?: string;
    },
  ) => {
    const token = getValidStoredToken();
    const params = new URLSearchParams({
      mode,
    });
    if (token) {
      params.set('token', token);
    }
    if (options?.enableIllustration) {
      params.set('enable_illustration', 'true');
      const resolvedProvider = options.providerId ?? options.provider;
      if (resolvedProvider) params.set('illustration_provider', resolvedProvider);
      if (options.model) params.set('illustration_model', options.model);
      if (options.imageSize) params.set('illustration_size', options.imageSize);
      params.set('remove_watermark', String(options.removeWatermark ?? true));
      if (options.prompt) params.set('illustration_prompt', options.prompt);
    }
    // EventSource 不走 axios 实例，必须动态读取当前 API 基址以支持运行期切换服务模式
    return `${getApiBase()}/generate/${projectId}/content/stream/${chapterId}?${params.toString()}`;
  },
  // POST 流式生成/按建议重写章节正文（支持长文本补充素材、多轮修改记忆与未保存草稿自动同步，不受 URL 长度限制）
  streamChapterPost: async (
    projectId: string,
    chapterId: string,
    payload: {
      mode?: string;
      supplement?: string;
      revision_instruction?: string;
      use_existing_content?: boolean;
      apply_revision_history?: boolean;
      current_content?: string;
      target_sub_node_ids?: string[];
      attach_only?: boolean;
      enable_illustration?: boolean;
      illustration_provider?: string;
      illustration_model?: string;
      illustration_size?: string;
      remove_watermark?: boolean;
      illustration_prompt?: string;
    },
    handlers: {
      onTaskId?: (taskId: string) => void;
      onProgress?: (info: { progress?: number; progress_message?: string }) => void;
      onChunk: (chunk: string) => void;
      onReplace?: (fullContent: string) => void;
      onDone: (meta: {
        word_count?: number;
        illustration_saved?: boolean;
        illustration_error?: string;
        revision_count?: number;
        version_count?: number;
        lint?: Record<string, unknown>;
        selfcheck?: Record<string, unknown>;
        task_id?: string;
        already_finished?: boolean;
        chapter_type?: string;
      }) => void;
      onError: (err: string) => void;
    },
    signal?: AbortSignal,
  ): Promise<void> => {
    const token = getValidStoredToken();
    let doneCalled = false;
    let errorCalled = false;
    let emittedTaskId = '';

    const emitTaskId = (rawTaskId?: unknown) => {
      if (typeof rawTaskId !== 'string') return;
      const tid = rawTaskId.trim();
      if (!tid || emittedTaskId) return;
      emittedTaskId = tid;
      handlers.onTaskId?.(tid);
    };

    const emitError = (msg: string) => {
      if (!errorCalled && !doneCalled) {
        errorCalled = true;
        handlers.onError(msg);
      }
    };

    const emitDone = (meta: {
      word_count?: number;
      illustration_saved?: boolean;
      illustration_error?: string;
      revision_count?: number;
      version_count?: number;
      lint?: Record<string, unknown>;
      selfcheck?: Record<string, unknown>;
      task_id?: string;
      already_finished?: boolean;
      chapter_type?: string;
    }) => {
      if (!doneCalled && !errorCalled) {
        doneCalled = true;
        handlers.onDone(meta);
      }
    };

    try {
      const res = await fetch(`${getApiBase()}/generate/${projectId}/content/stream/${chapterId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!res.ok) {
        let errText = `流式请求失败（HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}）`;
        try {
          const errJson = await res.json();
          if (errJson && typeof errJson === 'object') {
            const errObj = errJson as { code?: unknown; agent?: unknown; detail?: unknown; error?: unknown };
            const detail = errObj.detail ?? errObj.error;
            const formatted = formatValidationDetail(detail);
            if (formatted) {
              errText = formatted;
            }
            if (res.status === 409 && errObj.code === 'AGENT_DISABLED') {
              const agent = String(errObj.agent || '');
              emitAgentDisabledNotice({
                agent,
                detail: errText,
              });
              errText = `${errText}（可在「平台设置 → 智能体配置」重新启用）`;
            }
          }
        } catch {
          try {
            const rawText = await res.text();
            if (rawText.trim()) errText = rawText.trim();
          } catch {
            // 忽略解析失败，保留状态码文案
          }
        }
        emitError(errText);
        return;
      }

      const headerTaskId = res.headers.get('X-Task-Id')?.trim();
      if (headerTaskId) {
        emitTaskId(headerTaskId);
      }

      if (!res.body) {
        emitError('流式响应为空，请重试');
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      const processLine = (rawLine: string) => {
        const line = rawLine.replace(/\r$/, '');
        if (!line.startsWith('data:')) return;
        const dataStr = line.slice(5).trim();
        if (!dataStr) return;
        try {
          const parsed = JSON.parse(dataStr) as {
            content?: string;
            replace?: boolean;
            done?: boolean;
            progress?: number;
            progress_message?: string;
            word_count?: number;
            illustration_saved?: boolean;
            illustration_error?: string;
            revision_count?: number;
            version_count?: number;
            lint?: Record<string, unknown>;
            selfcheck?: Record<string, unknown>;
            task_id?: string;
            already_finished?: boolean;
            chapter_type?: string;
            error?: string;
          };
          if (typeof parsed.task_id === 'string' && parsed.task_id.trim()) {
            emitTaskId(parsed.task_id);
          }
          if (typeof parsed.progress_message === 'string' || typeof parsed.progress === 'number') {
            handlers.onProgress?.({
              progress: typeof parsed.progress === 'number' ? parsed.progress : undefined,
              progress_message:
                typeof parsed.progress_message === 'string' ? parsed.progress_message : undefined,
            });
          }
          if (parsed.error) {
            emitError(String(parsed.error));
            return;
          }
          if (parsed.replace && typeof parsed.content === 'string') {
            if (handlers.onReplace) {
              handlers.onReplace(parsed.content);
            } else {
              handlers.onChunk(parsed.content);
            }
          } else if (typeof parsed.content === 'string' && parsed.content.length > 0) {
            handlers.onChunk(parsed.content);
          }
          if (parsed.done) {
            emitDone({
              word_count: parsed.word_count,
              illustration_saved: parsed.illustration_saved,
              illustration_error: parsed.illustration_error,
              revision_count: parsed.revision_count,
              version_count: parsed.version_count,
              lint: parsed.lint,
              selfcheck: parsed.selfcheck,
              task_id: parsed.task_id ?? (emittedTaskId || undefined),
              already_finished: parsed.already_finished,
              chapter_type: parsed.chapter_type,
            });
          }
        } catch {
          handlers.onChunk(dataStr);
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          const tail = decoder.decode();
          if (tail) buffer += tail;
          if (buffer.trim()) {
            const remainingLines = buffer.split('\n');
            for (const line of remainingLines) {
              processLine(line);
              if (errorCalled || doneCalled) break;
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
          if (errorCalled || doneCalled) {
            try {
              await reader.cancel();
            } catch {
              // 忽略取消异常
            }
            return;
          }
        }
      }

      if (!doneCalled && !errorCalled && !signal?.aborted) {
        emitError('流式生成连接异常中断，内容未完整传输');
      }
    } catch (e: unknown) {
      if (
        signal?.aborted ||
        (e instanceof DOMException && e.name === 'AbortError') ||
        (e instanceof Error && e.name === 'AbortError')
      ) {
        return;
      }
      emitError(getApiErrorMessage(e, '流式生成连接中断'));
    }
  },
  saveChapterIllustration: (
    projectId: string,
    chapterId: string,
    payload: { image_url?: string; base64?: string },
  ) => api.put(`/generate/${projectId}/content/${chapterId}/illustration`, payload),
  // 章节局部/全文 AI 扩写/润色/精简/量化（不自动保存，供预览确认后再落库）
  expandChapter: (
    projectId: string,
    chapterId: string,
    payload: ChapterExpandRequest,
    options?: { asyncMode?: boolean },
  ) =>
    api.post<
      ChapterExpandResponse & {
        task_id?: string;
        task_type?: string;
        status?: string;
        already_running?: boolean;
      }
    >(
      `/generate/${projectId}/content/${chapterId}/expand`,
      payload,
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  // 一键智能流水线（含人工审核闸门）
  startPipeline: (
    projectId: string,
    payload?: { start_stage?: string; skip_gates?: boolean; max_concurrent?: number },
  ) =>
    api.post<{ task_id: string; status?: string; already_running?: boolean }>(
      `/generate/${projectId}/pipeline`,
      payload || {},
    ),
  getPipelineGates: (projectId: string) =>
    api.get<{ gates?: GateInfo[]; current_stage?: string; [key: string]: unknown }>(
      `/generate/${projectId}/pipeline/gates`,
    ),
  approvePipelineGate: (projectId: string, stage: string, notes?: string) =>
    api.post(`/generate/${projectId}/pipeline/gates/${encodeURIComponent(stage)}/approve`, {
      notes: notes || '',
    }),
  resetPipelineGate: (projectId: string, stage: string) =>
    api.delete(`/generate/${projectId}/pipeline/gates/${encodeURIComponent(stage)}`),
  mandatoryExtract: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post<{
      success?: boolean;
      data?: Record<string, unknown> | null;
      error?: string;
      warnings?: string[];
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
    }>(
      `/generate/${projectId}/mandatory-extract`,
      {},
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  batchGenerateChapters: (
    projectId: string,
    data?: {
      chapter_ids?: string[];
      force?: boolean;
      mode?: string;
      concurrency?: number;
      enable_illustration?: boolean;
      illustration_provider?: string;
      illustration_model?: string;
      illustration_size?: string;
      remove_watermark?: boolean;
      illustration_prompt?: string;
    },
  ) =>
    api.post<{
      task_id: string;
      task_type: string;
      status: string;
      already_running?: boolean;
      total_chapters?: number;
      concurrency?: number;
    }>(`/generate/${projectId}/chapters/batch`, data || {}),
  getMandatoryExtract: (projectId: string) =>
    api.get<{ success: boolean; has_data: boolean; data: Record<string, unknown> | null }>(
      `/generate/${projectId}/mandatory-extract`,
    ),
  generateStructure: (
    projectId: string,
    structureType: string,
    options?: { asyncMode?: boolean; applyMode?: 'append' | 'replace' | string },
  ) =>
    api.post(
      `/generate/${projectId}/structure/${structureType}`,
      options?.applyMode ? { apply_mode: options.applyMode } : {},
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  scoreCoverage: (projectId: string, useAi?: boolean) =>
    api.get(`/generate/${projectId}/score-coverage`, {
      params: useAi ? { use_ai: true } : undefined,
      timeout: useAi ? 180000 : undefined,
    }),
  getScoreCoverage: (projectId: string, useAi?: boolean) =>
    api.get(`/generate/${projectId}/score-coverage`, {
      params: useAi ? { use_ai: true } : undefined,
      timeout: useAi ? 180000 : undefined,
    }),
  evaluateScoreCoverage: (
    projectId: string,
    nodes?: OutlineNode[],
    autoSave?: boolean,
    useAi?: boolean,
    options?: { asyncMode?: boolean },
  ) => {
    const asyncMode = Boolean(options?.asyncMode);
    const body: Record<string, unknown> = {
      nodes,
      auto_save: Boolean(autoSave),
      use_ai: Boolean(useAi),
    };
    if (asyncMode) {
      body.async_mode = true;
    }
    const config: { timeout?: number; params?: { async_mode: boolean } } = {};
    if (useAi) {
      config.timeout = 180000;
    }
    if (asyncMode) {
      config.params = { async_mode: true };
    }
    return api.post(
      `/generate/${projectId}/score-coverage`,
      body,
      Object.keys(config).length > 0 ? config : undefined,
    );
  },
  startExportTask: (
    projectId: string,
    exportType: 'docx' | 'pdf' | 'package',
    template?: string,
    options?: ProjectExportOptions,
  ) => {
    const body: Record<string, unknown> = {
      template: template || 'government',
    };
    if (options?.copy_type !== undefined) body.copy_type = options.copy_type;
    if (options?.include_pdf !== undefined) body.include_pdf = options.include_pdf;
    if (options?.company_profile_id) body.company_profile_id = options.company_profile_id;
    if (typeof options?.enable_watermark === 'boolean') body.enable_watermark = options.enable_watermark;
    if (options?.watermark_text !== undefined && options.watermark_text !== '') {
      body.watermark_text = options.watermark_text;
    }
    if (typeof options?.allow_expired_certs === 'boolean') {
      body.allow_expired_certs = options.allow_expired_certs;
    }
    return api.post<{ task_id: string; task_type: string; status: string; already_running?: boolean }>(
      `/generate/${projectId}/export-task/${exportType}`,
      body,
    );
  },
  downloadExportTask: (projectId: string, taskId: string) =>
    api.get(`/generate/${projectId}/export-task/${encodeURIComponent(taskId)}/download`, {
      responseType: 'blob',
      timeout: 180000,
    }),
  exportDocx: (
    projectId: string,
    template: string = '通用标准标书',
    copyType: string = '正本',
    options?: Omit<ProjectExportOptions, 'copy_type' | 'include_pdf'>,
  ) =>
    api.get(
      `/generate/${projectId}/export/docx?${buildExportQueryString({
        template,
        copy_type: copyType,
        ...(options || {}),
      })}`,
      { responseType: 'blob', timeout: 180000 },
    ),
  exportPdf: (
    projectId: string,
    template: string = '通用标准标书',
    copyType: string = '正本',
    options?: Omit<ProjectExportOptions, 'copy_type' | 'include_pdf'>,
  ) =>
    api.get(
      `/generate/${projectId}/export/pdf?${buildExportQueryString({
        template,
        copy_type: copyType,
        ...(options || {}),
      })}`,
      { responseType: 'blob', timeout: 300000 },
    ),
  exportPackage: (
    projectId: string,
    template: string = '通用标准标书',
    includePdf: boolean = true,
    copyType: string = '正本',
    options?: Omit<ProjectExportOptions, 'copy_type' | 'include_pdf'>,
  ) =>
    api.get(
      `/generate/${projectId}/export/package?${buildExportQueryString({
        template,
        include_pdf: includePdf,
        copy_type: copyType,
        ...(options || {}),
      })}`,
      { responseType: 'blob', timeout: 300000 },
    ),
};

export const agentApi = {
  run: (projectId: string, payload?: Record<string, unknown>) =>
    api.post<{ task_id: string; status?: string }>('/agent/run', { project_id: projectId, ...(payload || {}) }),
  resume: (projectId: string) =>
    api.post<{ task_id: string; status?: string }>(`/agent/resume/${projectId}`),
  getTask: (taskId: string) =>
    api.get<BackgroundTaskResponse>(`/agent/task/${encodeURIComponent(taskId)}`),
  status: (projectId: string) =>
    api.get(`/agent/status/${projectId}`),
};

export const checkApi = {
  runProjectCheckAsync: (projectId: string, routeKey: string) =>
    api.post<{ task_id: string; task_type: string; status: string; already_running?: boolean }>(
      `/check/${projectId}/${routeKey}`,
      {},
      { params: { async_mode: true } },
    ),
  compliance: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/compliance`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  disqualification: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/disqualification`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  qualification: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/qualification`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  pricing: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/pricing`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  fitScore: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/fit-score`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  selfcheck: (
    projectId: string,
    payload?: { rerun_missing?: boolean; manual_confirmed_ids?: string[] },
    options?: { asyncMode?: boolean },
  ) =>
    api.post(`/check/${projectId}/selfcheck`, payload || {}, {
      timeout: payload?.rerun_missing ? 600000 : 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  fullCheck: (projectId: string) => api.post(`/check/${projectId}/full-check`, {}, { timeout: 300000 }),
  getTask: (taskId: string) => api.get<BackgroundTaskResponse>(`/check/task/${encodeURIComponent(taskId)}`),
  deposit: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/deposit`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  signature: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/signature`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  validity: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/validity`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  consistency: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/consistency`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  duplicate: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/duplicate`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  mandatoryReq: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/mandatory-req`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  docIntegrity: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/doc-integrity`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  aiTextCheck: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/ai-text-check`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  riskScore: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/risk-score`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  crossCheck: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/cross-check`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  sampleReport: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/sample-report`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  jointBid: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/joint-bid`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  ebidSubmit: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/ebid-submit`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  pricingLogic: (projectId: string, options?: { asyncMode?: boolean }) =>
    api.post(`/check/${projectId}/pricing-logic`, {}, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  listReports: (projectId: string, includeLatestDetail?: boolean) =>
    api.get<{ reports: Array<CheckReport & { detail?: any }>; latest_detail?: any }>(
      `/check/${projectId}/reports`,
      {
        params: includeLatestDetail ? { include_latest_detail: true } : undefined,
      },
    ),
  getReportDetail: (projectId: string, reportId: string) =>
    api.get<any>(`/check/${projectId}/reports/${reportId}`),
  exportReport: (projectId: string, reportId: string, format: 'markdown' | 'html' | 'pdf' | string = 'markdown') =>
    api.get(`/check/${projectId}/reports/${reportId}/export?format=${encodeURIComponent(format)}`, {
      responseType: 'blob',
      timeout: 180000,
    }),
  uploadCheck: (
    bidFile: File,
    tenderFile: File | null,
    checkType: string = 'fullCheck',
    projectId?: string,
    options?: { asyncMode?: boolean },
  ) => {
    const formData = new FormData();
    formData.append('bid_file', bidFile);
    if (tenderFile) {
      formData.append('tender_file', tenderFile);
    }
    formData.append('check_type', checkType);
    // 关联项目时：投标文件入库 + 检查报告落库
    if (projectId) {
      formData.append('project_id', projectId);
    }
    return api.post('/check/upload-check', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  // 上传外部成稿的投标文件到项目（type=bid），供项目模式检查使用
  uploadBid: (projectId: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/check/${projectId}/upload-bid`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  // 清除项目下已上传的外部投标成稿（type=bid），恢复以站内生成章节参与审查
  clearBidDocuments: (projectId: string) =>
    api.delete<{ success: boolean; deleted: number }>(`/check/${projectId}/bid-documents`),
};

export interface ExportVolumeGroup {
  title: string;
  chapter_ids: string[];
  reason?: string;
}

export interface SavedVolumePlan {
  origin: 'ai' | 'custom' | string;
  volume_groups: AiVolumeGroupResult[];
  basis_summary: string;
  is_refinement?: boolean;
  applied_tender_requirements?: boolean;
  applied_user_instruction?: boolean;
  warnings?: string[];
  template_recommendation?: VolumePlanTemplateRecommendation | null;
  updated_at?: string;
}

export interface SaveVolumePlanPayload {
  volume_groups: ExportVolumeGroup[];
  origin?: 'ai' | 'custom';
  basis_summary?: string;
  is_refinement?: boolean;
  applied_tender_requirements?: boolean;
  applied_user_instruction?: boolean;
  warnings?: string[];
  template_recommendation?: VolumePlanTemplateRecommendation | null;
}

export interface SaveVolumePlanResponse {
  success: boolean;
  project_id: string;
  saved_volume_plan: SavedVolumePlan | null;
}

export interface VolumePlanSubmissionNote {
  clause_no: string;
  topic: string;
  requirement: string;
}

export interface VolumePlanTenderRequirements {
  has_explicit_requirements: boolean;
  has_strict_format: boolean;
  detected_volumes: string[];
  required_chapters: string[];
  copies_and_sealing: string;
  sealing_requirements: string;
  submission_notes: VolumePlanSubmissionNote[];
  summary: string;
}

export interface VolumePlanTemplateHint {
  template: string;
  is_dark_bid: boolean;
  hint: string;
}

export interface VolumePlanTemplateRecommendation {
  recommended_template: string;
  reason: string;
  source: 'ai' | 'tender_analysis' | 'project_name' | 'default' | string;
  confidence: 'high' | 'medium' | 'low' | string;
  matched_signals?: string[];
  explicit_format_notes?: string[];
  is_dark_bid_required?: boolean;
}

export interface VolumePlanChapterMeta {
  id: string;
  title: string;
  word_count: number;
  status: string;
  chapter_type: string;
  is_volume: boolean;
  format_locked: boolean;
  children_titles: string[];
  description: string;
}

export interface VolumePlanContextResponse {
  project_id: string;
  project_name: string;
  has_analysis: boolean;
  outline_has_explicit_volumes: boolean;
  tender_requirements: VolumePlanTenderRequirements;
  template_hint: VolumePlanTemplateHint;
  template_recommendation?: VolumePlanTemplateRecommendation;
  available_templates?: Array<{ name: string; description: string }>;
  saved_volume_plan?: SavedVolumePlan | null;
  chapters: VolumePlanChapterMeta[];
}

export interface AiVolumeGroupResult {
  title: string;
  chapter_ids: string[];
  reason?: string;
}

export interface PlanVolumesPayload {
  user_instruction?: string;
  target_volume_count?: number;
  template?: string;
  current_volume_groups?: ExportVolumeGroup[];
}

export interface PlanVolumesResponse {
  project_id: string;
  source: string;
  is_refinement?: boolean;
  basis_summary: string;
  applied_tender_requirements: boolean;
  applied_user_instruction: boolean;
  volume_groups: AiVolumeGroupResult[];
  unassigned_chapter_ids: string[];
  warnings: string[];
  tender_requirements?: VolumePlanTenderRequirements;
  template_hint?: VolumePlanTemplateHint;
  template_recommendation?: VolumePlanTemplateRecommendation;
  saved?: boolean;
  updated_at?: string;
}

export interface ExportVolumeItem {
  volume_index: number;
  chapter_id: string;
  title: string;
  docx_path: string;
  docx_download_url?: string;
  filename: string;
  pdf_path?: string | null;
  pdf_filename?: string | null;
  pdf_download_url?: string | null;
  requested_formats?: string[];
  actual_formats?: string[];
  missing_formats?: string[];
  pdf_status?: 'not_requested' | 'completed' | 'failed' | string;
  pdf_error?: string | null;
  sub_section_count: number;
  word_count: number;
  chapter_ids?: string[];
  chapter_titles?: string[];
  chapter_count?: number;
}

export interface ExportVolumesPayload {
  template: string;
  include_pdf?: boolean;
  copy_type?: string;
  company_profile_id?: string;
  enable_watermark?: boolean;
  watermark_text?: string;
  allow_expired_certs?: boolean;
  is_draft?: boolean;
  export_version?: string;
  volume_groups?: ExportVolumeGroup[];
}

export interface PackageProjectPayload {
  template?: string;
  include_pdf?: boolean;
  split_volumes?: boolean;
  copy_type?: string;
  company_profile_id?: string;
  enable_watermark?: boolean;
  watermark_text?: string;
  allow_expired_certs?: boolean;
  is_draft?: boolean;
  export_version?: string;
  volume_groups?: ExportVolumeGroup[];
}

export interface ExportVolumesResponse {
  project_id: string;
  export_id?: string;
  export_version?: string;
  is_draft?: boolean;
  template: string;
  include_pdf?: boolean;
  status?: 'completed' | 'partial' | string;
  all_completed?: boolean;
  zip_path: string;
  zip_filename: string;
  download_url?: string;
  volumes: ExportVolumeItem[];
  missing_items?: Array<{
    volume_index: number;
    chapter_id?: string;
    volume_title: string;
    format: string;
    reason: string;
  }>;
  warnings?: string[];
}

export interface PackageProjectResponse extends ExportVolumesResponse {
  split_volumes?: boolean;
  output_path?: string;
  filename?: string;
}

export interface TemplateFillField {
  field_id: string;
  location: string;
  section_type: string;
  label: string;
  filled_value: string;
  status: 'filled' | 'unfilled';
  source: string;
  evidence?: string;
}

export interface TemplateFillResponse {
  session_id: string;
  original_filename: string;
  output_filename: string;
  summary: {
    total_fields: number;
    filled_count: number;
    unfilled_count: number;
  };
  fields: TemplateFillField[];
}

export type TemplateFillResult = TemplateFillResponse;

export async function getBlobApiErrorMessage(err: unknown, fallback: string): Promise<string> {
  const axiosErr = err as { response?: { status?: number; data?: unknown } };
  if (axiosErr?.response?.data instanceof Blob) {
    try {
      const text = await axiosErr.response.data.text();
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown };
          const formatted = formatValidationDetail(parsed.detail ?? parsed.error);
          if (formatted) return formatted;
        } catch {
          return summarizeErrorText(text) || fallback;
        }
      }
    } catch {
      // 回落通用错误解析
    }
  }
  return getApiErrorMessage(err, fallback);
}

export const formatApi = {
  format: (
    file: File,
    template: string = 'default',
    mode: string = 'format',
    options?: { asyncMode?: boolean },
  ) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/format?template=${encodeURIComponent(template)}&mode=${encodeURIComponent(mode)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  exportPdf: (file: File, template: string = 'default', options?: { asyncMode?: boolean }) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/export-pdf?template=${encodeURIComponent(template)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  checkFormat: (file: File, template: string = 'default', options?: { asyncMode?: boolean }) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/check-format?template=${encodeURIComponent(template)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  diffFormat: (file: File, template: string = 'default', options?: { asyncMode?: boolean }) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/diff-format?template=${encodeURIComponent(template)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  beautify: (file: File, options?: { asyncMode?: boolean }) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post('/format/beautify', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  listTemplates: () => api.get('/format/templates'),
  getTemplate: (name: string) => api.get(`/format/templates/${encodeURIComponent(name)}`),
  saveTemplate: (name: string, config: Record<string, unknown>) => api.put(`/format/templates/${encodeURIComponent(name)}`, config),
  deleteTemplate: (name: string) => api.delete(`/format/templates/${encodeURIComponent(name)}`),
  downloadFile: (path: string) =>
    api.get(`/format/download?path=${encodeURIComponent(path)}`, {
      responseType: 'blob',
      timeout: 180000,
    }),
  download: (path: string) =>
    api.get(`/format/download?path=${encodeURIComponent(path)}`, {
      responseType: 'blob',
      timeout: 180000,
    }),
  getVolumePlanContext: (projectId: string, template?: string) =>
    api.get<VolumePlanContextResponse>(
      `/format/volume-plan-context/${encodeURIComponent(projectId)}`,
      {
        params: template && template !== 'none' ? { template } : undefined,
      },
    ),
  saveVolumePlan: (projectId: string, payload: SaveVolumePlanPayload) =>
    api.put<SaveVolumePlanResponse>(
      `/format/volume-plan/${encodeURIComponent(projectId)}`,
      payload,
    ),
  planVolumes: (
    projectId: string,
    payload?: PlanVolumesPayload,
    options?: { asyncMode?: boolean },
  ) =>
    api.post<
      PlanVolumesResponse & {
        task_id?: string;
        task_type?: string;
        status?: string;
        already_running?: boolean;
      }
    >(
      `/format/plan-volumes/${encodeURIComponent(projectId)}`,
      payload || {},
      {
        timeout: 120000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  exportVolumes: (
    projectId: string,
    payload: ExportVolumesPayload,
    options?: { asyncMode?: boolean },
  ) =>
    api.post<
      ExportVolumesResponse & {
        task_id?: string;
        task_type?: string;
        already_running?: boolean;
      }
    >(
      `/format/export-volumes/${encodeURIComponent(projectId)}`,
      payload,
      {
        timeout: 300000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    ),
  packageProject: (
    projectId: string,
    payload?: PackageProjectPayload,
  ) =>
    api.post<PackageProjectResponse>(
      `/format/package/${encodeURIComponent(projectId)}`,
      payload || {},
      { timeout: 300000 },
    ),
  getProjectCover: (projectId: string) =>
    api.get<{
      project_id: string;
      cover: BidCoverConfig;
      export_template: string;
      company_profile_id?: string | null;
    }>(`/format/project/${projectId}/cover`),
  saveProjectCover: (projectId: string, payload: BidCoverConfig) =>
    api.put<{ success: boolean; project_id: string; cover: BidCoverConfig }>(
      `/format/project/${projectId}/cover`,
      payload,
    ),
  saveProjectExportTemplate: (projectId: string, template: string) =>
    api.put<{ success: boolean; project_id: string; export_template: string }>(
      `/format/project/${projectId}/export-template`,
      { template },
    ),
  checkProjectFormat: (
    projectId: string,
    payload?: { template?: string; copy_type?: string },
    options?: { asyncMode?: boolean },
  ) =>
    api.post<{
      success: boolean;
      project_id: string;
      template: string;
      output_path?: string;
      generated_chapters?: string;
      format_warning?: string | null;
      data?: Record<string, unknown>;
      error?: string;
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
    }>(`/format/project/${projectId}/check`, payload || {}, {
      timeout: 180000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  compareRevisions: (
    original: File,
    revised: File,
    author: string = 'BidMaster-Pro',
    options?: { asyncMode?: boolean },
  ) => {
    const formData = new FormData();
    formData.append('original', original);
    formData.append('revised', revised);
    return api.post(`/format/revision?author=${encodeURIComponent(author)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
};

export const templateFillerApi = {
  analyzeAndFill: (
    file: File,
    options?: { kbNames?: string[]; extraInstruction?: string },
  ) => {
    const formData = new FormData();
    formData.append('file', file);
    if (options?.kbNames !== undefined) {
      formData.append('kb_names', JSON.stringify(options.kbNames));
    }
    if (options?.extraInstruction && options.extraInstruction.trim()) {
      formData.append('extra_instruction', options.extraInstruction.trim());
    }
    return api.post<TemplateFillResponse>('/template-filler/analyze-and-fill', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
    });
  },
  applyEdits: (sessionId: string, updates: Record<string, string>) =>
    api.post<TemplateFillResponse>(
      '/template-filler/apply-edits',
      { session_id: sessionId, updates },
      { timeout: 120000 },
    ),
  download: (sessionId: string) =>
    api.get(`/template-filler/download?session_id=${encodeURIComponent(sessionId)}`, {
      responseType: 'blob',
      timeout: 180000,
    }),
};

export interface SkillSummary {
  name: string;
  description: string;
  category: string;
  version?: string;
  triggers?: string[];
  agent_key?: string | null;
  requires_llm?: boolean;
}

export interface SkillDetail extends SkillSummary {
  class_name?: string;
  module?: string;
  source_file?: string;
  docstring?: string;
  parameters?: string[];
  skill_doc?: string;
  skill_md_meta?: Record<string, unknown>;
}

export const skillApi = {
  list: () => api.get<{ skills: SkillSummary[] }>('/skills/'),
  get: (name: string) => api.get<SkillDetail>(`/skills/${encodeURIComponent(name)}`),
  execute: (name: string, parameters: Record<string, unknown>, projectId: string = '') =>
    api.post(`/skills/${encodeURIComponent(name)}/execute?project_id=${projectId}`, parameters),
};

export type ModelCapability = 'llm' | 'embedding' | 'image';
export type LlmProtocol = 'openai' | 'openai_responses' | 'anthropic';
export type EmbeddingProtocol = 'openai';
export type ImageProtocol =
  | 'openai_image'
  | 'siliconflow_image'
  | 'volcengine_ark'
  | 'dashscope_image'
  | '';

export interface LlmProtocolInfo {
  id: LlmProtocol;
  name: string;
  endpoint_hint?: string;
  default_base: string;
}

export interface ImageProtocolInfo {
  id: string;
  name: string;
  endpoint_hint?: string;
}

export interface ModelProviderModels {
  llm: string[];
  embedding: string[];
  image: string[];
}

export interface ModelProviderItem {
  id: string;
  name: string;
  api_base: string;
  has_api_key: boolean;
  api_key_masked: string;
  llm_protocol: LlmProtocol;
  image_protocol: string;
  capabilities: ModelCapability[];
  models: ModelProviderModels;
  is_builtin: boolean;
  enabled: boolean;
  configured: boolean;
  sort_order: number;
  custom_headers?: Record<string, string>;
  extra?: Record<string, unknown>;
}

export interface ImageBindingConfig {
  default_size?: string;
  remove_watermark?: boolean;
  [key: string]: unknown;
}

export interface ModelBindingItem<C extends ModelCapability = ModelCapability> {
  capability: C;
  provider_id: string;
  model: string;
  config?: C extends 'image' ? ImageBindingConfig : Record<string, unknown>;
}

export interface ModelHubResponse {
  protocols: {
    llm: LlmProtocolInfo[];
    image: ImageProtocolInfo[];
  };
  providers: ModelProviderItem[];
  bindings: {
    llm: ModelBindingItem<'llm'>;
    embedding: ModelBindingItem<'embedding'>;
    image: ModelBindingItem<'image'>;
  };
}

export interface CreateModelProviderRequest {
  id?: string;
  name: string;
  api_base: string;
  api_key?: string;
  llm_protocol: LlmProtocol;
  image_protocol: string;
  capabilities: ModelCapability[];
  models?: Partial<ModelProviderModels>;
  enabled?: boolean;
  custom_headers?: Record<string, string>;
  extra?: Record<string, unknown>;
}

export interface UpdateModelProviderRequest {
  name?: string;
  api_base?: string;
  api_key?: string;
  clear_api_key?: boolean;
  llm_protocol?: LlmProtocol;
  image_protocol?: string;
  capabilities?: ModelCapability[];
  models?: Partial<ModelProviderModels>;
  enabled?: boolean;
  custom_headers?: Record<string, string>;
  extra?: Record<string, unknown>;
}

export interface ModelProviderMutationResponse {
  success: boolean;
  provider: ModelProviderItem;
  error?: string;
}

export interface FetchProviderModelsRequest {
  provider_id?: string;
  api_base?: string;
  api_key?: string;
  llm_protocol?: LlmProtocol;
  kind?: 'all' | 'llm' | 'embedding' | 'image';
  custom_headers?: Record<string, string>;
}

export interface FetchProviderModelsResponse {
  success: boolean;
  models: ModelProviderModels;
  raw_total: number;
  latency_ms?: number;
  error?: string;
}

export interface TestModelProviderRequest {
  provider_id?: string;
  api_base?: string;
  api_key?: string;
  llm_protocol?: LlmProtocol;
  model?: string;
  custom_headers?: Record<string, string>;
}

export interface TestModelProviderResponse {
  success: boolean;
  latency_ms?: number;
  models_count?: number;
  protocol?: LlmProtocol;
  endpoint?: string;
  message?: string;
  error?: string;
}

export interface UpdateModelBindingRequest {
  provider_id: string;
  model: string;
  config?: Record<string, unknown>;
}

export interface UpdateModelBindingResponse {
  success: boolean;
  binding: ModelBindingItem;
  error?: string;
}

export interface TestModelBindingRequest {
  capability: ModelCapability;
  provider_id: string;
  model?: string;
  api_base?: string;
  api_key?: string;
  llm_protocol?: LlmProtocol;
  image_protocol?: string;
  custom_headers?: Record<string, string>;
}

export interface TestModelBindingResponse {
  success: boolean;
  message?: string;
  response?: string;
  dimension?: number;
  image_url?: string;
  base64?: string;
  latency_ms?: number;
  error?: string;
}

export interface AgentModelConfig {
  name: string;
  display_name: string;
  description: string;
  provider_id?: string;
  model: string;
  temperature: number;
  top_p?: number | null;
  max_tokens: number;
  context_window?: number;
  memory_window?: number;
  max_iterations?: number;
  enable_project_context?: boolean;
  custom_instructions?: string;
  system_prompt?: string;
  default_system_prompt?: string;
  skills?: string[];
  default_skills?: string[];
  skills_customized?: boolean;
  enabled: boolean;
}

export interface LlmProviderInfo {
  id: string;
  name: string;
  protocol: LlmProtocol;
  api_base: string;
  models: string[];
}

export interface CurrentLlmConfig {
  protocol: LlmProtocol;
  model: string;
  api_base: string;
  has_api_key: boolean;
  api_key_masked: string;
}

export interface LlmProvidersResponse {
  protocols?: LlmProtocolInfo[];
  providers: LlmProviderInfo[];
  current?: CurrentLlmConfig;
}

export interface FetchModelsRequest {
  protocol: LlmProtocol | EmbeddingProtocol | string;
  api_base: string;
  api_key?: string;
  kind?: 'llm' | 'embedding';
  provider_id?: string;
}

export interface FetchModelsResponse {
  success: boolean;
  models: string[];
  total: number;
  protocol?: string;
  filtered?: boolean;
  error?: string;
}

export interface TestLlmConnectionRequest {
  protocol: LlmProtocol;
  model: string;
  api_base: string;
  api_key: string;
}

export interface SetDefaultModelRequest {
  protocol: LlmProtocol;
  model: string;
  api_base: string;
  api_key: string;
  clear_api_key?: boolean;
}

export interface EmbeddingPresetInfo {
  id: string;
  name: string;
  protocol: EmbeddingProtocol;
  api_base: string;
  models: string[];
}

export interface EmbeddingConfigResponse {
  protocol: EmbeddingProtocol;
  model: string;
  api_base: string;
  has_api_key: boolean;
  api_key_masked: string;
  presets: EmbeddingPresetInfo[];
}

export interface SaveEmbeddingConfigRequest {
  protocol: EmbeddingProtocol;
  model: string;
  api_base?: string;
  api_key?: string;
  clear_api_key?: boolean;
}

export interface SaveEmbeddingConfigResponse {
  success: boolean;
  protocol?: EmbeddingProtocol;
  model: string;
  api_base: string;
  has_api_key: boolean;
  api_key_masked?: string;
  error?: string;
}

export interface TestEmbeddingRequest {
  protocol?: EmbeddingProtocol;
  model?: string;
  api_base?: string;
  api_key?: string;
}

export interface TestEmbeddingResponse {
  success: boolean;
  protocol?: EmbeddingProtocol;
  dimension?: number;
  model?: string;
  message?: string;
  error?: string;
}

export interface KnowledgeBaseItem {
  id: string;
  name: string;
  doc_count: number;
  embedding_model?: string;
  collection_name?: string;
  created_at?: string | null;
}

export interface KnowledgeUploadResponse {
  success: boolean;
  chunks_added: number;
  total_docs: number;
  warnings?: string[];
}

export interface KnowledgeSearchResult {
  text: string;
  score: number;
  metadata?: {
    source?: string;
    kb_id?: string;
    [key: string]: unknown;
  };
}

export interface KnowledgeDocumentItem {
  doc_name: string;
  chunks_count: number;
  uploaded_at?: string | null;
  file_type?: string | null;
  [key: string]: unknown;
}

export interface KnowledgeDocumentListResponse {
  documents: KnowledgeDocumentItem[];
  total?: number;
  doc_count?: number;
}

export interface KnowledgeDocumentDeleteResponse {
  success: boolean;
  deleted_chunks?: number;
  doc_count?: number;
}

export interface LlmReadinessResponse {
  llm_ready: boolean;
  embedding_ready: boolean;
  image_ready: boolean;
  default_llm_provider: string;
  default_llm_model: string;
}

export interface ModelUsageLlmSummary {
  requests: number;
  stream_requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_requests: number;
  total_latency_ms: number;
  avg_latency_ms: number;
  unit?: string;
}

export interface ModelUsageEmbeddingSummary {
  requests: number;
  input_texts: number;
  prompt_tokens: number;
  total_tokens: number;
  estimated_requests: number;
  total_latency_ms: number;
  avg_latency_ms: number;
  unit?: string;
  chunk_unit?: string;
}

export interface ModelUsageImageSummary {
  requests: number;
  images_generated: number;
  total_tokens: number;
  sizes: Record<string, number>;
  total_latency_ms: number;
  avg_latency_ms: number;
  unit?: string;
}

export interface ModelUsageModelItem {
  key: string;
  capability: ModelCapability;
  provider_id: string;
  provider_name: string;
  model: string;
  protocol: string;
  requests: number;
  stream_requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  input_texts: number;
  dimension: number;
  images_generated: number;
  sizes: Record<string, number>;
  estimated_requests: number;
  total_latency_ms: number;
  avg_latency_ms: number;
  last_used_at: string;
}

export interface ModelUsageRecentCallItem {
  timestamp: string;
  capability: ModelCapability;
  provider_id: string;
  provider_name: string;
  model: string;
  protocol: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  input_texts: number;
  dimension: number;
  images_generated: number;
  image_size: string;
  latency_ms: number;
  is_stream: boolean;
  estimated: boolean;
}

export interface ModelUsageOverview {
  total_calls: number;
  llm_calls: number;
  embedding_calls: number;
  image_calls: number;
  language_and_embedding_tokens: number;
  llm_total_tokens: number;
  embedding_total_tokens: number;
  embedding_input_texts: number;
  images_generated: number;
  active_models_count: number;
}

export interface ModelUsageReportResponse {
  // 兼容旧版顶层字段（大语言模型累计值）
  total_requests: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_tokens: number;
  // 新版统一分模型统计
  since_at?: string;
  updated_at?: string;
  overview?: ModelUsageOverview;
  by_capability?: {
    llm: ModelUsageLlmSummary;
    embedding: ModelUsageEmbeddingSummary;
    image: ModelUsageImageSummary;
  };
  models?: ModelUsageModelItem[];
  recent_calls?: ModelUsageRecentCallItem[];
}

export const llmApi = {
  // 轻量能力就绪探测（普通成员登录可读，不暴露密钥）
  getReadiness: () => api.get<LlmReadinessResponse>('/llm/readiness'),
  // 统一供应商池与能力默认路由（Model Hub）
  getModelHub: () => api.get<ModelHubResponse>('/llm/model-hub'),
  createModelProvider: (payload: CreateModelProviderRequest) =>
    api.post<ModelProviderMutationResponse>('/llm/model-providers', payload),
  updateModelProvider: (providerId: string, payload: UpdateModelProviderRequest) =>
    api.put<ModelProviderMutationResponse>(`/llm/model-providers/${encodeURIComponent(providerId)}`, payload),
  deleteModelProvider: (providerId: string) =>
    api.delete<{ success: boolean; error?: string }>(`/llm/model-providers/${encodeURIComponent(providerId)}`),
  fetchProviderModels: (providerId: string, payload: FetchProviderModelsRequest = { kind: 'all' }) =>
    api.post<FetchProviderModelsResponse>(
      `/llm/model-providers/${encodeURIComponent(providerId)}/fetch-models`,
      payload,
      { timeout: 30000 },
    ),
  fetchDraftProviderModels: (payload: FetchProviderModelsRequest) =>
    api.post<FetchProviderModelsResponse>('/llm/model-providers/fetch-models', payload, {
      timeout: 30000,
    }),
  testModelProvider: (payload: TestModelProviderRequest) =>
    api.post<TestModelProviderResponse>('/llm/model-providers/test', payload, {
      timeout: 30000,
    }),
  updateModelBinding: (capability: ModelCapability, payload: UpdateModelBindingRequest) =>
    api.put<UpdateModelBindingResponse>(`/llm/model-bindings/${capability}`, payload),
  testModelBinding: (payload: TestModelBindingRequest) =>
    api.post<TestModelBindingResponse>('/llm/model-bindings/test', payload, {
      timeout: payload.capability === 'image' ? 120000 : 30000,
    }),

  // 向后兼容旧接口与智能体/统计接口
  listProviders: () => api.get<LlmProvidersResponse>('/llm/providers'),
  testConnection: (config: TestLlmConnectionRequest) =>
    api.post<{ success: boolean; protocol?: LlmProtocol; response?: string; error?: string }>('/llm/test', config),
  getUsage: () => api.get<ModelUsageReportResponse>('/llm/usage'),
  resetUsage: () => api.delete<ModelUsageReportResponse>('/llm/usage'),
  listAgentModels: () => api.get<{ agents: AgentModelConfig[] }>('/llm/agent-models'),
  updateAgentModel: (name: string, config: Partial<AgentModelConfig> & Record<string, unknown>) =>
    api.put(`/llm/agent-models/${encodeURIComponent(name)}`, config),
  resetAgentModels: () => api.post('/llm/agent-models/reset'),
  setDefaultModel: (config: SetDefaultModelRequest) =>
    api.put<{ success: boolean; protocol?: LlmProtocol; model?: string; has_api_key?: boolean; error?: string }>(
      '/llm/default-model',
      config,
    ),
  fetchModels: (payload: FetchModelsRequest) =>
    api.post<FetchModelsResponse>('/llm/fetch-models', payload, { timeout: 20000 }),
  getEmbeddingConfig: () => api.get<EmbeddingConfigResponse>('/llm/embedding-config'),
  saveEmbeddingConfig: (payload: SaveEmbeddingConfigRequest) =>
    api.put<SaveEmbeddingConfigResponse>('/llm/embedding-config', payload),
  testEmbedding: (payload: TestEmbeddingRequest) =>
    api.post<TestEmbeddingResponse>('/llm/embedding-test', payload, { timeout: 30000 }),
};

export interface TenderChannelSpec {
  code: string;
  name: string;
}

export interface TenderNetSpec {
  id: string;
  name: string;
  summary: string;
  source_ids: string[];
  source_count: number;
}

export interface TenderBreakerStatus {
  failures: number;
  circuit_open: boolean;
  open_until: string | null;
  last_error: string;
}

export interface TenderRegionSpec {
  region: string;
  source_ids: string[];
  source_count: number;
  searchable_count?: number;
}

export interface TenderSourceSpec {
  id: string;
  name: string;
  region: string;
  net_id: string;
  net_name: string;
  industry: string;
  origin: string;
  home_url: string;
  engine_mode: 'http' | 'hybrid' | string;
  supports_keyword_search: boolean;
  interval_minutes: number;
  channels: TenderChannelSpec[];
  breaker?: TenderBreakerStatus;
}

export interface TenderSpanSpec {
  code: string;
  label: string;
  hours: number;
}

export interface TenderBrowserInfo {
  available: boolean;
  selenium_installed: boolean;
  chrome_found: boolean;
  chrome_path?: string;
  browser_type?: string;
}

export interface TenderCatalogResponse {
  nets: TenderNetSpec[];
  regions?: TenderRegionSpec[];
  sources: TenderSourceSpec[];
  spans: TenderSpanSpec[];
  notice_types: string[];
  provinces: string[];
  browser?: TenderBrowserInfo;
}

export interface TenderContact {
  name?: string;
  phone?: string;
  role?: string;
}

export interface TenderNoticeItem {
  id: string;
  task_id: string;
  content_id: string;
  title: string;
  url: string;
  source: string;
  source_id: string;
  biz_net: string;
  industry: string;
  notice_type: string;
  area: string;
  pub_date: string;
  project_code?: string | null;
  budget?: string | null;
  budget_label?: string | null;
  tender_end_time?: string | null;
  purchaser?: string | null;
  agency?: string | null;
  purchase_method?: string | null;
  winning_bidder?: string | null;
  winning_amount?: string | null;
  contacts: TenderContact[];
  file_urls: string[];
  has_annex: boolean;
  brief_text: string;
  content?: string;
  keyword_score: number;
  relevance_score: number;
  category: string;
  is_hot: boolean;
  hot_score: number;
  extra_meta?: Record<string, unknown>;
  created_at?: string | null;
}

export interface TenderNoticeSearchParams {
  q?: string;
  biz_net?: string;
  source_id?: string;
  notice_type?: string;
  area?: string;
  has_annex?: boolean;
  only_unexpired?: boolean;
  budget_min?: number;
  budget_max?: number;
  sort_by?: 'pub_date' | 'relevance' | 'budget_desc' | string;
  category?: string;
  task_id?: string;
  page?: number;
  page_size?: number;
}

export type TenderNoticeExportParams = Omit<TenderNoticeSearchParams, 'page' | 'page_size'>;

export interface TenderNoticeSearchResponse {
  total: number;
  page: number;
  page_size: number;
  items: TenderNoticeItem[];
}

export interface DirectCrawlRequest {
  source_ids?: string[];
  biz_nets?: string[];
  regions?: string[];
  channels?: string[];
  keywords?: string;
  exclude_keywords?: string;
  must_contain_keywords?: string;
  lookback_hours?: number;
  max_pages?: number;
  pace?: string;
  strict_filter?: boolean;
  task_id?: string;
}

export interface DirectCrawlSiteNotice {
  source_id?: string;
  site?: string;
  home_url?: string;
  search_url?: string;
  reason?: string;
  error?: string;
}

export interface DirectCrawlResponse {
  success: boolean;
  task_id?: string;
  saved_count?: number;
  total_crawled?: number;
  after_filter?: number;
  keyword_matched_count?: number;
  duplicates_skipped?: number;
  sources_used?: string[];
  results?: TenderNoticeItem[];
  manual_portal_sites?: DirectCrawlSiteNotice[];
  blocked_sites?: DirectCrawlSiteNotice[];
  errors?: DirectCrawlSiteNotice[];
  crawled_at?: string;
  error?: string;
}

export type CrawlStreamEvent =
  | { type: 'init'; total_sources: number }
  | {
      type: 'source_start';
      source_id: string;
      site: string;
      completed: number;
      total_sources: number;
    }
  | {
      type: 'source_done';
      source_id: string;
      site: string;
      completed: number;
      total_sources: number;
      crawled_count: number;
      duplicates: number;
      status: 'ok' | 'blocked' | 'manual' | 'error' | string;
      message?: string;
    }
  | { type: 'complete'; data: DirectCrawlResponse }
  | { type: 'error'; error: string };

export interface NoticeAIPickRequest {
  company_profile: string;
  threshold?: number;
  limit?: number;
  q?: string;
  biz_net?: string;
  source_id?: string;
  notice_type?: string;
  area?: string;
  only_unexpired?: boolean;
}

export interface NoticeAIPickResponse {
  success: boolean;
  scanned_count?: number;
  matched_count?: number;
  threshold?: number;
  items?: TenderNoticeItem[];
  error?: string;
}

export interface NewsSchedulerStatus {
  running: boolean;
  last_tick_at: string | null;
  active_tasks_count: number;
}

export interface CreateManualNoticeRequest {
  title: string;
  url?: string;
  source_id?: string;
  source?: string;
  pub_date?: string;
  project_code?: string;
  content?: string;
}

export type UpdateNoticeRequest = Partial<{
  notice_type: string;
  area: string;
  purchaser: string;
  agency: string;
  project_code: string;
  budget: string;
  tender_end_time: string;
  purchase_method: string;
  category: string;
}>;

export interface ConvertToProjectResponse {
  success: boolean;
  project_id: string;
  name: string;
  status?: string;
  created_at?: string;
  workflow?: ProjectWorkflow;
  documents_count: number;
  warnings?: string[];
}

export interface MonitorTaskItem {
  id: string;
  name: string;
  keywords: string;
  exclude_keywords?: string;
  must_contain_keywords?: string;
  sites: string[];
  biz_nets?: string[];
  regions?: string[];
  lookback_hours?: number;
  max_pages?: number;
  interval_minutes?: number;
  webhook_url?: string;
  enabled: boolean;
  last_run_at?: string | null;
  created_at?: string | null;
  creator_name?: string;
}

export interface MonitorTaskCreateRequest {
  name: string;
  keywords: string;
  exclude_keywords?: string;
  must_contain_keywords?: string;
  sites?: string[];
  biz_nets?: string[];
  regions?: string[];
  lookback_hours?: number;
  max_pages?: number;
  interval_minutes?: number;
  webhook_url?: string;
}

export interface MonitorTaskUpdateRequest {
  enabled?: boolean;
  name?: string;
  keywords?: string;
  exclude_keywords?: string;
  must_contain_keywords?: string;
  sites?: string[];
  biz_nets?: string[];
  regions?: string[];
  lookback_hours?: number;
  max_pages?: number;
  interval_minutes?: number;
  webhook_url?: string;
}

/** 触发原生系统桌面通知（Electron 走主进程 Notification，Web 环境平滑回退浏览器 Notification API） */
export async function showDesktopNotification(
  title: string,
  body?: string,
  options?: { silent?: boolean },
): Promise<boolean> {
  try {
    if (typeof window !== 'undefined' && window.electronAPI?.showDesktopNotification) {
      const res = await window.electronAPI.showDesktopNotification({
        title,
        body,
        silent: options?.silent,
      });
      return Boolean(res?.success);
    }
    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') {
        new Notification(title, { body });
        return true;
      }
      if (Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm === 'granted') {
          new Notification(title, { body });
          return true;
        }
      }
    }
  } catch {
    // 忽略受限环境或通知权限拒绝异常
  }
  return false;
}

export const newsApi = {
  listTasks: () => api.get<{ tasks: MonitorTaskItem[] }>('/news/tasks'),
  createTask: (data: MonitorTaskCreateRequest) => api.post('/news/tasks', data),
  updateTask: (id: string, data: MonitorTaskUpdateRequest) => api.patch(`/news/tasks/${id}`, data),
  deleteTask: (id: string) => api.delete(`/news/tasks/${id}`),
  runTask: (id: string, options?: { asyncMode?: boolean }) =>
    api.post<{
      success?: boolean;
      data?: {
        saved_count?: number;
        total_crawled?: number;
        results?: TenderNoticeItem[];
        [key: string]: any;
      };
      error?: string;
      message?: string;
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
      [key: string]: any;
    }>(`/news/tasks/${id}/run`, {}, {
      timeout: 180000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  semanticFilter: (
    taskId: string,
    companyProfile: string = '',
    threshold: number = 0.6,
    options?: { asyncMode?: boolean },
  ) => {
    const query =
      companyProfile.length <= 300
        ? `company_profile=${encodeURIComponent(companyProfile)}&threshold=${threshold}`
        : `threshold=${threshold}`;
    return api.post<{
      success?: boolean;
      data?: {
        filtered?: TenderNoticeItem[];
        [key: string]: any;
      };
      error?: string;
      message?: string;
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
      [key: string]: any;
    }>(
      `/news/tasks/${taskId}/semantic-filter?${query}`,
      { company_profile: companyProfile, threshold },
      {
        timeout: 180000,
        params: options?.asyncMode ? { async_mode: true } : undefined,
      },
    );
  },
  listResults: (taskId: string) => api.get(`/news/tasks/${taskId}/results`),
  todayHot: (category: string = 'all', limit: number = 50) =>
    api.get(`/news/today-hot?category=${category}&limit=${limit}`),
  refreshHot: (options?: { asyncMode?: boolean }) =>
    api.post<{
      success?: boolean;
      message?: string;
      error?: string;
      data?: Record<string, any>;
      task_id?: string;
      task_type?: string;
      status?: string;
      already_running?: boolean;
      [key: string]: any;
    }>('/news/refresh-hot', {}, {
      timeout: 180000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  getCatalog: () => api.get<TenderCatalogResponse>('/news/catalog'),
  getSchedulerStatus: () => api.get<NewsSchedulerStatus>('/news/scheduler/status'),
  resetBreaker: (sourceId?: string) =>
    api.post<{ success: boolean }>('/news/breaker/reset', { source_id: sourceId ?? null }),
  directCrawl: (data: DirectCrawlRequest) =>
    api.post<DirectCrawlResponse>('/news/crawl', data, { timeout: 180000 }),
  startAsyncCrawl: (data: Record<string, any>) =>
    api.post<{ task_id: string; task_type: string; status: string; already_running?: boolean }>(
      '/news/crawl/async',
      data,
    ),
  streamDirectCrawl: async (
    data: DirectCrawlRequest,
    onEvent: (event: CrawlStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<DirectCrawlResponse> => {
    const token = getValidStoredToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const fallbackToDirect = async (): Promise<DirectCrawlResponse> => {
      const res = await newsApi.directCrawl(data);
      onEvent({ type: 'complete', data: res.data });
      return res.data;
    };

    let response: Response;
    try {
      response = await fetch(`${getApiBase()}/news/crawl/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
        signal,
      });
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw err;
      }
      return fallbackToDirect();
    }

    if (!response.ok) {
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        return fallbackToDirect();
      }
      let detail = `流式采集失败（HTTP ${response.status}）`;
      try {
        const errJson = (await response.json()) as { detail?: unknown };
        if (typeof errJson?.detail === 'string' && errJson.detail) {
          detail = errJson.detail;
        }
      } catch {
        // 忽略非 JSON 响应体
      }
      throw new Error(detail);
    }

    if (!response.body) {
      return fallbackToDirect();
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finalData: DirectCrawlResponse | null = null;
    let streamError: string | null = null;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payloadStr = line.slice(5).trim();
      if (!payloadStr || payloadStr === '[DONE]') return;
      try {
        const parsed = JSON.parse(payloadStr) as CrawlStreamEvent;
        if (!parsed || typeof parsed !== 'object' || !('type' in parsed)) return;
        onEvent(parsed);
        if (parsed.type === 'complete' && parsed.data) {
          finalData = parsed.data;
        } else if (parsed.type === 'error') {
          streamError = parsed.error || '采集执行异常';
        }
      } catch {
        // 忽略单行解析异常
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      }
      const tail = decoder.decode();
      if (tail) buffer += tail;
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) {
          processLine(line);
        }
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw err;
      }
      if (finalData) {
        return finalData;
      }
      return fallbackToDirect();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // 忽略锁释放异常
      }
    }

    if (streamError) {
      throw new Error(streamError);
    }
    if (finalData) {
      return finalData;
    }
    return fallbackToDirect();
  },
  searchNotices: (params: TenderNoticeSearchParams) =>
    api.get<TenderNoticeSearchResponse>('/news/notices', { params }),
  aiPickNotices: (payload: NoticeAIPickRequest, options?: { asyncMode?: boolean }) =>
    api.post<
      NoticeAIPickResponse & {
        task_id?: string;
        task_type?: string;
        status?: string;
        already_running?: boolean;
      }
    >('/news/notices/ai-pick', payload, {
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
  exportNoticesExcel: (params: TenderNoticeExportParams) =>
    api.get<Blob>('/news/notices/export', {
      params,
      responseType: 'blob',
      timeout: 120000,
    }),
  getNoticeDetail: (id: string) => api.get<{ notice: TenderNoticeItem }>(`/news/notices/${id}`),
  createManualNotice: (data: CreateManualNoticeRequest) =>
    api.post<{ success: boolean; duplicate?: boolean; notice: TenderNoticeItem }>('/news/notices', data),
  updateNotice: (id: string, data: UpdateNoticeRequest) =>
    api.patch<{ success: boolean; notice: TenderNoticeItem }>(`/news/notices/${id}`, data),
  deleteNotice: (id: string) => api.delete<{ success: boolean }>(`/news/notices/${id}`),
  convertToProject: (
    id: string,
    data?: { project_name?: string; download_attachments?: boolean },
    options?: { asyncMode?: boolean },
  ) =>
    api.post<
      ConvertToProjectResponse & {
        task_id?: string;
        task_type?: string;
        already_running?: boolean;
      }
    >(`/news/notices/${id}/to-project`, data || {}, {
      timeout: 180000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    }),
};

export const knowledgeApi = {
  list: () => api.get<{ knowledge_bases: KnowledgeBaseItem[] }>('/knowledge/'),
  create: (data: { name: string; embedding_model?: string }) =>
    api.post<{ id: string; name: string; collection_name: string }>('/knowledge/', data),
  delete: (id: string) => api.delete<{ success: boolean }>(`/knowledge/${id}`),
  upload: (id: string, file: File, options?: { asyncMode?: boolean }) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post<
      KnowledgeUploadResponse & {
        task_id?: string;
        task_type?: string;
        status?: string;
        already_running?: boolean;
      }
    >(`/knowledge/${encodeURIComponent(id)}/upload`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  search: (id: string, query: string, topK: number = 5) =>
    api.post<{ results: KnowledgeSearchResult[] }>(
      `/knowledge/${id}/search?query=${encodeURIComponent(query)}&top_k=${topK}`,
    ),
  reindex: (kbId: string) =>
    api.post<{ task_id: string; task_type: string; status: string }>(
      `/knowledge/${encodeURIComponent(kbId)}/reindex`,
    ),
  listDocuments: (kbId: string) =>
    api.get<KnowledgeDocumentListResponse>(`/knowledge/${encodeURIComponent(kbId)}/documents`),
  deleteDocument: (kbId: string, docName: string) =>
    api.delete<KnowledgeDocumentDeleteResponse>(`/knowledge/${encodeURIComponent(kbId)}/documents`, {
      params: { doc_name: docName },
    }),
};

export const rbacApi = {
  listRoles: () => api.get('/rbac/roles'),
  createRole: (data: { name: string; display_name: string; description?: string }) => api.post('/rbac/roles', data),
  updateRole: (id: string, data: { display_name?: string; description?: string }) => api.put(`/rbac/roles/${id}`, data),
  deleteRole: (id: string) => api.delete(`/rbac/roles/${id}`),
  listPermissions: () => api.get('/rbac/permissions'),
  assignPermissions: (roleId: string, permissionIds: string[]) => api.post(`/rbac/roles/${roleId}/permissions`, { permission_ids: permissionIds }),
  removePermission: (roleId: string, permissionId: string) => api.delete(`/rbac/roles/${roleId}/permissions/${permissionId}`),
  listUsers: () => api.get('/rbac/users'),
  createUser: (data: { email: string; name: string; password: string; role_name?: string; role_ids?: string[] }) =>
    api.post('/rbac/users', data),
  updateUser: (
    id: string,
    data: { name?: string; email?: string; password?: string; role_ids?: string[]; is_active?: boolean },
  ) => api.put(`/rbac/users/${id}`, data),
  deleteUser: (id: string) => api.delete(`/rbac/users/${id}`),
  unbindUserIdentity: (userId: string, provider: string) =>
    api.delete<{ success: boolean; revoked_sessions: number }>(`/rbac/users/${userId}/identities/${encodeURIComponent(provider)}`),
  assignRoles: (userId: string, roleIds: string[]) => api.post(`/rbac/users/${userId}/roles`, { role_ids: roleIds }),
  removeRole: (userId: string, roleId: string) => api.delete(`/rbac/users/${userId}/roles/${roleId}`),
  checkPermission: (userId: string, permissionCode: string) => api.post('/rbac/check-permission', { user_id: userId, permission_code: permissionCode }),
  initRbac: () => api.post('/rbac/init'),
};

export interface AiImageProviderItem {
  id: string;
  name: string;
  display_name: string;
  configured: boolean;
  image_protocol: string;
  models: string[];
  description: string;
}

export interface AiImageActiveBinding {
  provider_id: string;
  provider_name: string;
  model: string;
  image_protocol: string;
  configured: boolean;
  default_size: string;
  remove_watermark: boolean;
}

export interface AiImageProvidersResponse {
  providers: AiImageProviderItem[];
  active_binding?: AiImageActiveBinding;
}

export interface AiImageGenerateRequest {
  prompt: string;
  provider?: string;
  provider_id?: string;
  model?: string;
  image_size?: string;
  remove_watermark?: boolean;
  project_id?: string;
  chapter_id?: string;
}

export interface AiImageGenerateResponse {
  success?: boolean;
  data?: {
    image_url?: string;
    url?: string;
    base64?: string;
    provider?: string;
    provider_id?: string;
    provider_name?: string;
    model?: string;
    image_protocol?: string;
    prompt?: string;
    image_size?: string;
    saved_illustration?: any;
  };
  saved_illustration?: any;
  error?: string;
  task_id?: string;
  task_type?: string;
  status?: string;
  already_running?: boolean;
}

export const aiImageApi = {
  generate: (
    promptOrPayload: string | AiImageGenerateRequest,
    providerOrOptions?: string | { asyncMode?: boolean },
    imageSize: string = 'landscape_16_9',
    removeWatermark?: boolean,
  ) => {
    const isOptionsArg =
      typeof providerOrOptions === 'object' && providerOrOptions !== null;
    const provider =
      typeof providerOrOptions === 'string' ? providerOrOptions : 'default';
    const options = isOptionsArg ? providerOrOptions : undefined;
    const payload: AiImageGenerateRequest =
      typeof promptOrPayload === 'string'
        ? {
            prompt: promptOrPayload,
            provider,
            provider_id: provider && provider !== 'default' ? provider : '',
            image_size: imageSize,
            remove_watermark: removeWatermark,
          }
        : promptOrPayload;
    return api.post<AiImageGenerateResponse>('/ai-image/generate', payload, {
      timeout: 120000,
      params: options?.asyncMode ? { async_mode: true } : undefined,
    });
  },
  listProviders: () => api.get<AiImageProvidersResponse>('/ai-image/providers'),
  saveConfig: (provider: string, apiKey: string) => api.put('/ai-image/config', { provider, api_key: apiKey }),
};

export interface ProjectExportOptions {
  copy_type?: string;
  include_pdf?: boolean;
  company_profile_id?: string;
  enable_watermark?: boolean;
  watermark_text?: string;
  allow_expired_certs?: boolean;
}

export function buildExportQueryString(params: {
  template: string;
  copy_type: string;
  include_pdf?: boolean;
  company_profile_id?: string;
  enable_watermark?: boolean;
  watermark_text?: string;
  allow_expired_certs?: boolean;
}): string {
  const qs = new URLSearchParams();
  qs.set('template', params.template);
  if (typeof params.include_pdf === 'boolean') {
    qs.set('include_pdf', String(params.include_pdf));
  }
  qs.set('copy_type', params.copy_type);
  if (params.company_profile_id) {
    qs.set('company_profile_id', params.company_profile_id);
  }
  if (typeof params.enable_watermark === 'boolean') {
    qs.set('enable_watermark', String(params.enable_watermark));
  }
  if (params.watermark_text !== undefined && params.watermark_text !== '') {
    qs.set('watermark_text', params.watermark_text);
  }
  if (typeof params.allow_expired_certs === 'boolean') {
    qs.set('allow_expired_certs', String(params.allow_expired_certs));
  }
  return qs.toString();
}

export interface CompanyProfileSummary {
  id: string;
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
  is_default?: boolean;
  asset_count?: number;
  expired_asset_count?: number;
  expiring_soon_count?: number;
  created_at?: string;
  updated_at?: string;
}

export interface CompanyProfilesListResponse {
  profiles: CompanyProfileSummary[];
  default_profile_id?: string | null;
}

export interface ProjectExportWatermarkConfig {
  enabled: boolean;
  text: string;
}

export interface ProjectCompanyBinding {
  project_id?: string;
  company_profile_id?: string | null;
  effective_profile_id?: string | null;
  export_watermark?: Partial<ProjectExportWatermarkConfig> | null;
}

export interface ProjectCompanyBindingUpdate {
  company_profile_id?: string | null;
  export_watermark?: ProjectExportWatermarkConfig;
}

export interface ExportCheckMissingField {
  placeholder: string;
  label: string;
  chapters: string[];
}

export interface ExportCheckMissingCert {
  slot_key: string;
  label: string;
  chapters: string[];
}

export interface ExportCheckExpiredCert {
  asset_id: string;
  slot_key: string;
  title: string;
  expires_at: string;
  days_overdue: number;
  referenced: boolean;
  chapters: string[];
}

export interface ExportCheckExpiringSoonCert {
  asset_id: string;
  slot_key: string;
  title: string;
  expires_at: string;
  days_remaining: number;
  referenced: boolean;
}

export interface ExportCheckDarkBidLeak {
  field_label: string;
  chapter_title: string;
  hit_count: number;
}

export interface ExportCheckDarkBidGuard {
  active: boolean;
  blocked_placeholder_count: number;
  blocked_cert_count: number;
  literal_leaks: ExportCheckDarkBidLeak[];
}

export interface PendingManualItem {
  chapter_id: string;
  chapter_title: string;
  sub_section: string;
  location: string;
  label: string;
  raw_marker: string;
  snippet: string;
}

export interface ExportReadinessReport {
  project_id: string;
  template: string;
  is_dark_bid: boolean;
  profile_id: string | null;
  profile_name: string;
  can_export_cleanly: boolean;
  has_blocking_expired_certs: boolean;
  referenced_placeholders: string[];
  missing_profile_fields: ExportCheckMissingField[];
  referenced_cert_slots: string[];
  missing_certificates: ExportCheckMissingCert[];
  expired_certificates: ExportCheckExpiredCert[];
  expiring_soon_certificates: ExportCheckExpiringSoonCert[];
  dark_bid_guard: ExportCheckDarkBidGuard;
  pending_manual_items?: PendingManualItem[];
  pending_manual_count?: number;
}

export const projectCompanyApi = {
  listProfiles: () => api.get<CompanyProfilesListResponse>('/company/profiles'),
  getProjectBinding: (projectId: string) =>
    api.get<ProjectCompanyBinding>(`/company/projects/${projectId}/binding`),
  saveProjectBinding: (projectId: string, payload: ProjectCompanyBindingUpdate) =>
    api.put<ProjectCompanyBinding & { success?: boolean }>(
      `/company/projects/${projectId}/binding`,
      payload,
    ),
  checkProjectExportReadiness: (
    projectId: string,
    payload?: { template?: string; company_profile_id?: string },
  ) =>
    api.post<ExportReadinessReport>(
      `/company/projects/${projectId}/export-check`,
      payload || {},
    ),
};

export interface CompanyPlaceholderMeta {
  label: string;
  sensitive?: boolean;
  isTable?: boolean;
}

export const COMPANY_PLACEHOLDER_LABELS: Record<string, CompanyPlaceholderMeta> = {
  'company.name': { label: '企业全称' },
  'company.short_name': { label: '企业简称' },
  'company.credit_code': { label: '统一社会信用代码' },
  'company.registered_capital': { label: '注册资本' },
  'company.established_date': { label: '成立日期' },
  'company.company_type': { label: '企业类型' },
  'company.address': { label: '注册地址' },
  'company.registered_address': { label: '注册地址' },
  'company.business_scope': { label: '经营范围' },
  'company.phone': { label: '联系电话' },
  'company.email': { label: '企业邮箱' },
  'company.website': { label: '企业网站' },
  'company.postal_code': { label: '邮政编码' },
  'company.bank_name': { label: '开户银行' },
  'company.bank_account': { label: '银行账号' },
  'legal_rep.name': { label: '法定代表人姓名' },
  'legal_rep.title': { label: '法定代表人职务' },
  'legal_rep.phone': { label: '法定代表人电话' },
  'legal_rep.id_no': { label: '法定代表人身份证号', sensitive: true },
  'authorized_rep.name': { label: '授权代表姓名' },
  'authorized_rep.title': { label: '授权代表职务' },
  'authorized_rep.phone': { label: '授权代表电话' },
  'authorized_rep.id_no': { label: '授权代表身份证号', sensitive: true },
  'shareholders.table': { label: '股东名单及出资结构表', sensitive: true, isTable: true },
};

export interface CertSlotMeta {
  label: string;
  sensitive?: boolean;
}

export const CERT_SLOT_LABELS: Record<string, CertSlotMeta> = {
  business_license: { label: '营业执照' },
  bank_permit: { label: '开户许可证 / 基本户信息' },
  legal_rep_id_card: { label: '法人身份证（正反面）', sensitive: true },
  legal_rep_id_front: { label: '法人身份证人像面', sensitive: true },
  legal_rep_id_back: { label: '法人身份证国徽面', sensitive: true },
  authorized_rep_id_card: { label: '授权代表身份证（正反面）', sensitive: true },
  authorized_rep_id_front: { label: '授权代表身份证人像面', sensitive: true },
  authorized_rep_id_back: { label: '授权代表身份证国徽面', sensitive: true },
  shareholder_id: { label: '股东身份证 / 主体资格证明', sensitive: true },
  iso_9001: { label: 'ISO 9001 质量管理体系认证' },
  iso_14001: { label: 'ISO 14001 环境管理体系认证' },
  iso_45001: { label: 'ISO 45001 职业健康安全认证' },
  iso_27001: { label: 'ISO 27001 信息安全认证' },
  iso_20000: { label: 'ISO 20000 IT服务管理认证' },
  cmmi: { label: 'CMMI 资质证书' },
  qualification_cert: { label: '行业资质证书' },
  credit_report: { label: '信用记录截图' },
  audit_report: { label: '财务审计报告 / 关键页', sensitive: true },
  tax_social_proof: { label: '完税与社保证明' },
  other_cert: { label: '其他证照' },
};

export interface QuickInsertPlaceholderItem {
  snippet: string;
  label: string;
  group: 'basic' | 'sensitive' | 'cert_core' | 'cert_qual';
  sensitive?: boolean;
  blockLine?: boolean;
}

export const COMPANY_QUICK_INSERT_ITEMS: QuickInsertPlaceholderItem[] = [
  { snippet: '{{company.name}}', label: '企业全称', group: 'basic' },
  { snippet: '{{company.short_name}}', label: '企业简称', group: 'basic' },
  { snippet: '{{company.credit_code}}', label: '统一社会信用代码', group: 'basic' },
  { snippet: '{{company.registered_capital}}', label: '注册资本', group: 'basic' },
  { snippet: '{{company.established_date}}', label: '成立日期', group: 'basic' },
  { snippet: '{{company.address}}', label: '注册地址', group: 'basic' },
  { snippet: '{{company.phone}}', label: '联系电话', group: 'basic' },
  { snippet: '{{company.email}}', label: '企业邮箱', group: 'basic' },
  { snippet: '{{company.bank_name}}', label: '开户银行', group: 'basic' },
  { snippet: '{{company.bank_account}}', label: '银行账号', group: 'basic' },
  { snippet: '{{legal_rep.name}}', label: '法定代表人姓名', group: 'basic' },
  { snippet: '{{legal_rep.title}}', label: '法定代表人职务', group: 'basic' },
  { snippet: '{{legal_rep.phone}}', label: '法定代表人电话', group: 'basic' },
  { snippet: '{{authorized_rep.name}}', label: '授权代表姓名', group: 'basic' },
  { snippet: '{{authorized_rep.title}}', label: '授权代表职务', group: 'basic' },
  { snippet: '{{authorized_rep.phone}}', label: '授权代表电话', group: 'basic' },
  { snippet: '{{legal_rep.id_no}}', label: '法人身份证号', group: 'sensitive', sensitive: true },
  { snippet: '{{authorized_rep.id_no}}', label: '授权代表身份证号', group: 'sensitive', sensitive: true },
  {
    snippet: '{{shareholders.table}}',
    label: '股东名单及出资结构表',
    group: 'sensitive',
    sensitive: true,
    blockLine: true,
  },
];

export const CERT_QUICK_INSERT_ITEMS: QuickInsertPlaceholderItem[] = [
  { snippet: '[[证照:business_license]]', label: '营业执照', group: 'cert_core', blockLine: true },
  { snippet: '[[证照:bank_permit]]', label: '开户许可证 / 基本户', group: 'cert_core', blockLine: true },
  {
    snippet: '[[证照:legal_rep_id_card]]',
    label: '法人身份证（正反面同页）',
    group: 'cert_core',
    sensitive: true,
    blockLine: true,
  },
  {
    snippet: '[[证照:authorized_rep_id_card]]',
    label: '授权代表身份证（正反面）',
    group: 'cert_core',
    sensitive: true,
    blockLine: true,
  },
  {
    snippet: '[[证照:shareholder_id]]',
    label: '股东身份证 / 主体证明',
    group: 'cert_core',
    sensitive: true,
    blockLine: true,
  },
  { snippet: '[[证照:iso_9001]]', label: 'ISO 9001 质量体系认证', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:iso_14001]]', label: 'ISO 14001 环境体系认证', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:iso_45001]]', label: 'ISO 45001 职业健康安全', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:iso_27001]]', label: 'ISO 27001 信息安全认证', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:cmmi]]', label: 'CMMI 资质证书', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:qualification_cert]]', label: '行业资质证书', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:credit_report]]', label: '信用记录截图', group: 'cert_qual', blockLine: true },
  { snippet: '[[证照:audit_report]]', label: '财务审计报告 / 关键页', group: 'cert_qual', sensitive: true, blockLine: true },
  { snippet: '[[证照:tax_social_proof]]', label: '完税与社保证明', group: 'cert_qual', blockLine: true },
];

export function getDefaultWatermarkText(projectName?: string | null): string {
  const cleaned = (projectName || '').trim() || '本项目';
  return `仅供《${cleaned}》投标使用，他用无效`;
}

export function isSensitivePlaceholderKey(placeholderOrKey: string): boolean {
  const key = placeholderOrKey.replace(/^\{\{\s*|\s*\}\}$/g, '').trim();
  return Boolean(COMPANY_PLACEHOLDER_LABELS[key]?.sensitive);
}

export function resolveCertSlotJumpKey(rawSlotKey: string): string {
  const base = rawSlotKey.split(/[:：]/)[0]?.trim() || '';
  if (base === 'legal_rep_id_card') return 'legal_rep_id_front';
  if (base === 'authorized_rep_id_card') return 'authorized_rep_id_front';
  return base;
}

export function buildKnowledgeJumpRoute(
  kind: 'profile' | 'profile_sensitive' | 'assets' | 'advisor',
  slotKey?: string,
): string {
  if (kind === 'profile_sensitive') return '/knowledge?tab=profile&section=sensitive';
  if (kind === 'profile') return '/knowledge?tab=profile';
  if (kind === 'advisor') return '/knowledge?advisor=1';
  const resolved = slotKey ? resolveCertSlotJumpKey(slotKey) : '';
  return resolved ? `/knowledge?tab=assets&slot=${encodeURIComponent(resolved)}` : '/knowledge?tab=assets';
}

export interface ParsedCertTag {
  raw: string;
  slotKey: string;
  keyword: string;
  caption: string;
  label: string;
  sensitive: boolean;
}

export function parseCertTagRaw(rawTag: string): ParsedCertTag | null {
  const m = rawTag.match(/^\[\[证照[:：]\s*([^\]\n]+)\]\]$/);
  if (!m) return null;
  const body = m[1].trim();
  if (!body) return null;
  const pipeIdx = body.indexOf('|');
  const slotPart = (pipeIdx >= 0 ? body.slice(0, pipeIdx) : body).trim();
  const caption = (pipeIdx >= 0 ? body.slice(pipeIdx + 1) : '').trim();
  const colonMatch = slotPart.match(/[:：]/);
  const colonIdx = colonMatch && typeof colonMatch.index === 'number' ? colonMatch.index : -1;
  const slotKey = (colonIdx >= 0 ? slotPart.slice(0, colonIdx) : slotPart).trim();
  const keyword = (colonIdx >= 0 ? slotPart.slice(colonIdx + 1) : '').trim();
  if (!slotKey) return null;
  const meta = CERT_SLOT_LABELS[slotKey];
  return {
    raw: rawTag,
    slotKey,
    keyword,
    caption,
    label: meta?.label || slotKey,
    sensitive: Boolean(meta?.sensitive),
  };
}

export function matchStandaloneCertLine(trimmedLine: string): ParsedCertTag | null {
  return parseCertTagRaw(trimmedLine.trim());
}

export function matchStandaloneShareholdersTableLine(trimmedLine: string): boolean {
  return /^\{\{\s*shareholders\.table\s*\}\}$/.test(trimmedLine.trim());
}

export type InlineRichToken =
  | { type: 'text'; raw: string }
  | { type: 'bold'; raw: string; text: string }
  | { type: 'todo'; raw: string }
  | {
      type: 'company_placeholder';
      raw: string;
      key: string;
      label: string;
      sensitive: boolean;
      isTable: boolean;
    }
  | ({ type: 'cert_tag' } & ParsedCertTag);

const INLINE_RICH_TOKEN_RE =
  /(\*\*[^*]+\*\*|【待补[^】]*】|\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}|\[\[证照[:：][^\]\n]+\]\])/g;

export function parseInlineRichTokens(text: string): InlineRichToken[] {
  if (!text) return [];
  const parts = text.split(INLINE_RICH_TOKEN_RE);
  const tokens: InlineRichToken[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith('**') && part.endsWith('**') && part.length >= 5) {
      tokens.push({ type: 'bold', raw: part, text: part.slice(2, -2) });
      continue;
    }
    if (part.startsWith('【待补') && part.endsWith('】')) {
      tokens.push({ type: 'todo', raw: part });
      continue;
    }
    if (part.startsWith('{{') && part.endsWith('}}')) {
      const key = part.slice(2, -2).trim();
      const meta = COMPANY_PLACEHOLDER_LABELS[key];
      tokens.push({
        type: 'company_placeholder',
        raw: part,
        key,
        label: meta?.label || key,
        sensitive: Boolean(meta?.sensitive),
        isTable: Boolean(meta?.isTable),
      });
      continue;
    }
    if (part.startsWith('[[证照') && part.endsWith(']]')) {
      const parsed = parseCertTagRaw(part);
      if (parsed) {
        tokens.push({ type: 'cert_tag', ...parsed });
        continue;
      }
    }
    tokens.push({ type: 'text', raw: part });
  }
  return tokens;
}

export function insertSnippetAtCursor(
  content: string,
  snippet: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
  options?: { blockLine?: boolean },
): { nextContent: string; cursorPos: number } {
  const safeStart =
    typeof selectionStart === 'number' && Number.isFinite(selectionStart)
      ? Math.max(0, Math.min(content.length, selectionStart))
      : content.length;
  const safeEnd =
    typeof selectionEnd === 'number' && Number.isFinite(selectionEnd)
      ? Math.max(safeStart, Math.min(content.length, selectionEnd))
      : safeStart;

  const before = content.slice(0, safeStart);
  const after = content.slice(safeEnd);
  let inserted = snippet;
  if (options?.blockLine) {
    const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
    const suffix = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
    inserted = `${prefix}${snippet}${suffix}`;
  }
  return {
    nextContent: before + inserted + after,
    cursorPos: safeStart + inserted.length,
  };
}

export function applyProfileToCover(
  currentCover: BidCoverConfig,
  profile: CompanyProfileSummary,
): BidCoverConfig {
  const nextName = (profile.name || '').trim();
  const switchingCompany = Boolean(
    currentCover.bidder_name?.trim() && nextName && currentCover.bidder_name.trim() !== nextName,
  );
  const nextLegalRep = (profile.legal_rep_name || '').trim();
  const nextAuthorizedRep = (profile.authorized_rep_name || '').trim();
  return {
    ...currentCover,
    bidder_name: nextName || currentCover.bidder_name || '',
    legal_rep: nextLegalRep || (switchingCompany ? '' : currentCover.legal_rep || ''),
    authorized_rep: nextAuthorizedRep || (switchingCompany ? '' : currentCover.authorized_rep || ''),
  };
}

export function isExpiredCertGateBlocking(
  readiness: ExportReadinessReport | null | undefined,
  allowExpiredCerts: boolean,
): boolean {
  if (!readiness || readiness.is_dark_bid) return false;
  return Boolean(readiness.has_blocking_expired_certs) && !allowExpiredCerts;
}

/* ==========================================================================
   管理中心 v2（Admin Console）API 契约
   ========================================================================== */

export type AdminOverviewRange = '7d' | '30d' | '90d';

export interface AdminOverviewKpi {
  members_total: number;
  members_active: number;
  users_total?: number;
  users_active?: number;
  projects_total: number;
  projects_in_progress: number;
  projects_new: number;
  projects_completed: number;
  words_total: number;
  tokens_total: number;
  cost_total: number | null;
  unpriced_tokens?: number;
}

export interface AdminStageDistributionItem {
  stage: string;
  label: string;
  count: number;
}

export interface AdminTrendPoint {
  date: string;
  projects_created: number;
  tokens: number;
  cost?: number | null;
  active_users: number;
  llm_calls?: number;
}

export interface AdminTopMember {
  user_id: string;
  name: string;
  projects: number;
  words: number;
  tokens: number;
  cost?: number | null;
}

export interface AdminUpcomingDeadlineItem {
  project_id: string;
  name: string;
  owner_name?: string;
  procurement_unit?: string;
  budget_display?: string;
  bid_deadline?: string;
  bid_deadline_date?: string | null;
  days_left: number;
}

export interface AdminOverviewResponse {
  range?: AdminOverviewRange | string;
  kpi: AdminOverviewKpi;
  trend: {
    granularity?: string;
    points: AdminTrendPoint[];
  };
  stage_distribution?: AdminStageDistributionItem[];
  funnel?: AdminStageDistributionItem[];
  top_members: AdminTopMember[];
  upcoming_deadlines: AdminUpcomingDeadlineItem[];
  generated_at: string;
}

export interface AdminProjectOwner {
  id: string;
  name: string;
  email: string;
  is_active: boolean;
}

export interface AdminProjectTenderSummary {
  procurement_unit?: string;
  project_code?: string;
  procurement_method?: string;
  budget_display?: string;
  max_price_yuan?: number | null;
  bid_deadline?: string;
  bid_deadline_date?: string | null;
  days_left?: number | null;
  project_overview?: string;
}

export interface AdminProjectCheckCoverage {
  assessed?: number;
  total?: number;
  assessed_dimensions?: string[];
  missing_dimensions?: string[];
  missing_types?: string[];
}

export interface AdminProjectCheckSummary {
  report_id?: string;
  risk_level?: 'high' | 'medium' | 'low' | string;
  composite_score?: number | null;
  veto?: boolean;
  veto_count?: number;
  veto_reasons?: string[];
  coverage?: AdminProjectCheckCoverage | number | null;
  checked_at?: string | null;
}

export interface AdminProjectItem {
  id: string;
  name: string;
  status: string;
  owner?: AdminProjectOwner | null;
  created_at?: string | null;
  updated_at?: string | null;
  chapters_total: number;
  chapters_generated: number;
  words_total: number;
  tokens_total: number;
  llm_calls: number;
  cost?: number | null;
  last_usage_at?: string | null;
  workflow?: ProjectWorkflow;
  tender?: AdminProjectTenderSummary | null;
  check?: AdminProjectCheckSummary | null;
}

export interface AdminProjectListSummary {
  by_status?: Record<string, number>;
  projects_in_progress?: number;
  words_total?: number;
  tokens_total?: number;
  cost_total?: number | null;
}

export interface AdminProjectListResponse {
  items: AdminProjectItem[];
  total: number;
  page: number;
  page_size: number;
  summary?: AdminProjectListSummary;
}

export interface AdminProjectDetailDocument {
  id?: string;
  filename?: string;
  name?: string;
  doc_type?: string;
  file_size?: number;
  size_bytes?: number;
  created_at?: string | null;
}

export interface AdminProjectChapterItem {
  id: string;
  title: string;
  status: string;
  word_count: number;
  sort_order?: number;
  updated_at?: string | null;
}

export interface AdminUsageBySceneItem {
  scene: string;
  label?: string;
  calls: number;
  tokens?: number;
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  images?: number;
  cost?: number | null;
}

export interface AdminProjectDetailResponse {
  id: string;
  name: string;
  status: string;
  owner?: AdminProjectOwner | null;
  created_at?: string | null;
  updated_at?: string | null;
  workflow?: ProjectWorkflow;
  chapters_total?: number;
  chapters_generated?: number;
  words_total?: number;
  tokens_total?: number;
  llm_calls?: number;
  cost?: number | null;
  unpriced_tokens?: number;
  tender?: AdminProjectTenderSummary | null;
  chapters?: AdminProjectChapterItem[];
  latest_check?: AdminProjectCheckSummary | null;
  check?: AdminProjectCheckSummary | null;
  documents?: AdminProjectDetailDocument[];
  usage_by_scene?: AdminUsageBySceneItem[];
  recent_audits?: AdminAuditLogItem[];
  recent_events?: AdminAuditLogItem[];
}

export type AdminUsageGroupBy = 'user' | 'project' | 'scene' | 'model' | 'day';

export interface AdminUsageSummaryItem {
  key: string;
  label: string;
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  images: number;
  input_texts: number;
  avg_latency_ms?: number;
  estimated_ratio?: number;
  cost?: number | null;
  unpriced_tokens?: number;
}

export interface AdminUsageSummaryResponse {
  group_by: AdminUsageGroupBy | string;
  items: AdminUsageSummaryItem[];
  totals: {
    calls: number;
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    images: number;
    input_texts: number;
    avg_latency_ms?: number;
    estimated_ratio?: number;
    cost?: number | null;
    cost_total?: number | null;
    unpriced_tokens?: number;
    projects_with_usage?: number;
    avg_tokens_per_project?: number;
    avg_cost_per_project?: number | null;
  };
  range?: {
    from?: string;
    to?: string;
  };
  legacy_global_overview?: {
    total_tokens?: number;
    total_calls?: number;
    total_images?: number;
    total_embedding_texts?: number;
    started_at?: string | null;
    note?: string;
    [key: string]: unknown;
  } | null;
}

export interface AdminUsageLogItem {
  id: string;
  created_at: string;
  user_id?: string | null;
  user_name?: string;
  project_id?: string | null;
  project_name?: string;
  scene: string;
  scene_label?: string;
  action?: string;
  source?: string;
  task_id?: string;
  capability: 'llm' | 'embedding' | 'image' | string;
  provider_id?: string;
  provider_name?: string;
  model?: string;
  protocol?: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  input_texts: number;
  images_count: number;
  image_size?: string;
  latency_ms: number;
  is_stream: boolean;
  estimated: boolean;
  cost?: number | null;
}

export interface AdminUsageLogsResponse {
  items: AdminUsageLogItem[];
  total: number;
  page: number;
  page_size: number;
}

export interface AdminModelPriceItem {
  provider_id: string;
  provider_name?: string;
  model: string;
  capability?: 'llm' | 'embedding' | 'image' | string;
  input_price_per_mtok: number | null;
  output_price_per_mtok: number | null;
  image_price: number | null;
  calls?: number;
  last_used_at?: string | null;
}

export interface AdminModelPricingResponse {
  currency: string;
  items: AdminModelPriceItem[];
}

export interface AdminModelPriceUpsertItem {
  provider_id: string;
  model: string;
  input_price_per_mtok?: number | null;
  output_price_per_mtok?: number | null;
  image_price?: number | null;
}

export interface AdminMemberRoleBadge {
  id?: string;
  name: string;
  display_name?: string;
}

export interface AdminMemberItem {
  user_id: string;
  name: string;
  email: string;
  avatar?: string | null;
  role?: string;
  roles?: Array<AdminMemberRoleBadge | string>;
  is_active: boolean;
  has_password?: boolean;
  auth_providers?: string[];
  created_at?: string | null;
  last_login_at?: string | null;
  last_active_at?: string | null;
  online_sessions: number;
  projects_owned: number;
  projects_active: number;
  projects_completed?: number;
  chapters_generated: number;
  words_total: number;
  llm_calls: number;
  tokens_total: number;
  images: number;
  cost?: number | null;
}

export interface AdminMemberListResponse {
  items: AdminMemberItem[];
  total: number;
  page: number;
  page_size: number;
}

export interface AdminMemberDetailResponse {
  member?: AdminMemberItem;
  user?: AdminMemberItem;
  daily_trend?: Array<{ date: string; calls: number; tokens: number; cost?: number | null; words?: number }>;
  trend?: Array<{ date: string; calls: number; tokens: number; cost?: number | null; words?: number }>;
  usage_by_scene?: AdminUsageBySceneItem[];
  recent_projects?: Array<{
    id: string;
    name: string;
    status: string;
    words_total?: number;
    tokens_total?: number;
    cost?: number | null;
    updated_at?: string | null;
    created_at?: string | null;
  }>;
  recent_audits?: AdminAuditLogItem[];
}

export interface AdminSessionItem {
  session_id: string;
  user_id: string;
  user_name: string;
  email: string;
  auth_method: string;
  client_ip?: string;
  user_agent?: string;
  device?: string;
  created_at?: string | null;
  last_seen_at?: string | null;
  expires_at?: string | null;
  is_online: boolean;
  is_current: boolean;
}

export interface AdminSessionListResponse {
  items: AdminSessionItem[];
  total?: number;
  auth_required?: boolean;
}

export interface AdminAuditLogItem {
  id: string;
  created_at: string;
  actor_id?: string | null;
  actor_name?: string;
  actor_email?: string;
  category: string;
  action: string;
  target_type?: string;
  target_id?: string;
  target_name?: string;
  result: 'success' | 'failure' | 'denied' | string;
  client_ip?: string;
  user_agent?: string;
  detail?: Record<string, unknown> | null;
}

export interface AdminAuditLogsResponse {
  items: AdminAuditLogItem[];
  total: number;
  page: number;
  page_size: number;
}

export interface AdminAuditMetaResponse {
  categories?: Array<string | { key: string; code?: string; label?: string }>;
  actions?: Array<string | { key: string; code?: string; label?: string; category?: string }>;
  results?: string[];
}

export const adminApi = {
  getOverview: (range: AdminOverviewRange = '30d') =>
    api.get<AdminOverviewResponse>('/admin/overview', { params: { range } }),

  listProjects: (params?: {
    q?: string;
    owner_id?: string;
    status?: string;
    risk_level?: string;
    created_from?: string;
    created_to?: string;
    updated_from?: string;
    updated_to?: string;
    sort?: 'updated_at' | 'created_at' | 'words' | 'tokens' | 'name';
    order?: 'asc' | 'desc';
    page?: number;
    page_size?: number;
  }) => api.get<AdminProjectListResponse>('/admin/projects', { params }),

  getProjectDetail: (projectId: string) =>
    api.get<AdminProjectDetailResponse>(`/admin/projects/${encodeURIComponent(projectId)}`),

  transferProject: (projectId: string, payload: { new_owner_id: string; reason?: string }) =>
    api.post<{ project_id: string; from_user?: AdminProjectOwner; to_user?: AdminProjectOwner }>(
      `/admin/projects/${encodeURIComponent(projectId)}/transfer`,
      payload,
    ),

  archiveProject: (projectId: string) =>
    api.post<{ project_id?: string; status?: string }>(
      `/admin/projects/${encodeURIComponent(projectId)}/archive`,
    ),

  restoreProject: (projectId: string) =>
    api.post<{ project_id?: string; status?: string }>(
      `/admin/projects/${encodeURIComponent(projectId)}/restore`,
    ),

  deleteProject: (projectId: string, confirmName: string) =>
    api.delete<{ project_id: string; freed_bytes?: number }>(
      `/admin/projects/${encodeURIComponent(projectId)}`,
      { params: { confirm_name: confirmName } },
    ),

  getUsageSummary: (params?: {
    from?: string;
    to?: string;
    group_by?: AdminUsageGroupBy;
    capability?: string;
    user_id?: string;
    project_id?: string;
    scene?: string;
    provider_id?: string;
    limit?: number;
  }) => api.get<AdminUsageSummaryResponse>('/admin/usage/summary', { params }),

  getUsageLogs: (params?: {
    from?: string;
    to?: string;
    user_id?: string;
    project_id?: string;
    scene?: string;
    capability?: string;
    provider_id?: string;
    model?: string;
    page?: number;
    page_size?: number;
  }) => api.get<AdminUsageLogsResponse>('/admin/usage/logs', { params }),

  exportUsageCsv: (params?: {
    from?: string;
    to?: string;
    group_by?: AdminUsageGroupBy;
    capability?: string;
    user_id?: string;
    project_id?: string;
    scene?: string;
    provider_id?: string;
  }) => api.get<Blob>('/admin/usage/export.csv', { params, responseType: 'blob' }),

  getUsagePricing: () => api.get<AdminModelPricingResponse>('/admin/usage/pricing'),

  updateUsagePricing: (items: AdminModelPriceUpsertItem[]) =>
    api.put<AdminModelPricingResponse & { updated?: number; success?: boolean }>('/admin/usage/pricing', { items }),

  listMembers: (params?: {
    from?: string;
    to?: string;
    q?: string;
    role?: string;
    is_active?: boolean;
    sort?: 'tokens' | 'words' | 'projects' | 'last_active';
    order?: 'asc' | 'desc';
    page?: number;
    page_size?: number;
  }) => api.get<AdminMemberListResponse>('/admin/members', { params }),

  getMemberDetail: (userId: string, params?: { from?: string; to?: string }) =>
    api.get<AdminMemberDetailResponse>(`/admin/members/${encodeURIComponent(userId)}`, { params }),

  listSessions: (params?: { user_id?: string; online_only?: boolean }) =>
    api.get<AdminSessionListResponse>('/admin/sessions', { params }),

  revokeSession: (sessionId: string) =>
    api.delete<{ revoked?: boolean }>(`/admin/sessions/${encodeURIComponent(sessionId)}`),

  revokeUserSessions: (userId: string) =>
    api.post<{ revoked?: number }>(`/admin/users/${encodeURIComponent(userId)}/revoke-sessions`),

  listAuditLogs: (params?: {
    from?: string;
    to?: string;
    actor_id?: string;
    category?: string;
    action?: string;
    target_type?: string;
    target_id?: string;
    result?: string;
    q?: string;
    page?: number;
    page_size?: number;
  }) => api.get<AdminAuditLogsResponse>('/admin/audit-logs', { params }),

  getAuditMeta: () => api.get<AdminAuditMetaResponse>('/admin/audit-logs/meta'),
};

export default api;
