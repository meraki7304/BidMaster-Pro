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

export interface BackendStatus {
  state: 'idle' | 'starting' | 'running' | 'external' | 'stopped' | 'error';
  mode: ConnectionMode;
  port: number;
  apiBase: string;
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
  effectiveApiBase: string;
  backendStatus?: BackendStatus;
}

export interface SelectFileResult {
  canceled: boolean;
  filePaths: string[];
  filePath: string | null;
}

export interface ElectronAPI {
  apiBase: string;
  getConfig: () => Promise<DesktopConfig>;
  saveConfig: (data: {
    mode: ConnectionMode;
    remoteApiUrl?: string;
    localPort?: number;
  }) => Promise<DesktopConfig>;
  getBackendStatus: () => Promise<BackendStatus>;
  restartBackend: () => Promise<BackendStatus>;
  selectFile: (options?: Record<string, unknown>) => Promise<SelectFileResult>;
  openExternal?: (url: string) => Promise<{ success: boolean; error?: string }>;
  onMenuAction: (callback: (data: unknown) => void) => (() => void) | void;
}

declare global {
  interface Window {
    __BMP_API_BASE__?: string;
    electronAPI?: ElectronAPI;
  }
}

const API_BASE_STORAGE_KEY = 'bidmaster_api_base';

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

function getValidStoredToken(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem('bidmaster_token');
    if (!raw || raw === 'null' || raw === 'undefined') return null;
    return raw;
  } catch {
    return null;
  }
}

const apiBaseListeners = new Set<(nextBase: string) => void>();
let unauthorizedHandler: (() => void) | null = null;

export function subscribeApiBase(listener: (nextBase: string) => void): () => void {
  apiBaseListeners.add(listener);
  return () => {
    apiBaseListeners.delete(listener);
  };
}

export function registerUnauthorizedHandler(handler: () => void): void {
  unauthorizedHandler = handler;
}

// API 基址四级回退：
// 1) preload 注入的 window.__BMP_API_BASE__（Electron 主进程持久化配置 desktop-config.json / BMP_API_URL）
// 2) localStorage 持久化的自定义地址（非 Electron 浏览器场景兜底）
// 3) 构建期 VITE_API_BASE（自定义部署）
// 4) '/api'（开发模式，走 Vite proxy）
function resolveInitialApiBase(): string {
  const injectedBase = typeof window !== 'undefined' ? (window.__BMP_API_BASE__ || '').trim() : '';
  if (injectedBase) {
    return normalizeApiBase(injectedBase);
  }
  try {
    const savedBase =
      typeof localStorage !== 'undefined' ? (localStorage.getItem(API_BASE_STORAGE_KEY) || '').trim() : '';
    if (savedBase) {
      return normalizeApiBase(savedBase);
    }
  } catch {
    // 忽略受限存储环境错误
  }
  const envBase = (import.meta.env.VITE_API_BASE as string | undefined)?.trim();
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
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(API_BASE_STORAGE_KEY, normalized);
    }
  } catch {
    // 忽略受限存储环境错误
  }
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
    if (error.response?.status === 401) {
      const requestUrl = String(error.config?.url || '');
      const isLoginRequest = requestUrl.includes('/auth/login');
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
                state: { ...parsed.state, token: null, user: null },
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

export interface Project {
  id: string;
  name: string;
  status: string;
  created_at: string;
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
}

export interface QualificationRedlinePoint {
  id: string;
  clause_no: string;
  category: string;
  requirement: string;
  is_disqualification: boolean;
  evidence_required: string;
  consequence: string;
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
}

export interface CommercialContractPoint {
  id: string;
  clause_no: string;
  topic: string;
  value: string;
  detail: string;
  is_redline: boolean;
}

export interface SubmissionFormatPoint {
  id: string;
  clause_no: string;
  topic: string;
  requirement: string;
  deadline_or_location: string;
}

export interface RiskClarificationPoint {
  id: string;
  clause_no: string;
  category: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  clause_content: string;
  analysis: string;
  action_suggestion: string;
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
  sections: Array<{ title: string; level: number }> | null;
}

export interface InterpretAnalysisResponse {
  has_documents: boolean;
  has_parsed: boolean;
  has_analysis: boolean;
  analysis: InterpretAnalysisPayload | null;
  parse_info: {
    text_length: number;
    doc_metadata: Record<string, unknown> | null;
    sections_count?: number;
  } | null;
}

export interface CheckReport {
  id: string;
  type: string;
  risk_level: string;
  summary: Record<string, unknown>;
  created_at: string;
}

export interface OutlineNode {
  id: string;
  title: string;
  level: number;
  children: OutlineNode[];
  score_mapping?: string[];
  page_target?: number;
  status?: 'pending' | 'generating' | 'done';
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
  roles: Array<{ id: string; name: string; display_name: string }>;
}

/** 从 axios 错误中提取后端返回的 detail（FastAPI HTTPException），避免只显示 "Request failed with status code xxx" */
export function getApiErrorMessage(e: unknown, fallback = '请求失败'): string {
  if (axios.isAxiosError(e)) {
    const data: unknown = e.response?.data;
    const detail = (data && typeof data === 'object' ? (data as { detail?: unknown }).detail : undefined);
    if (typeof detail === 'string' && detail) return detail;
    if (detail !== undefined && detail !== null) return JSON.stringify(detail);
    if (e.response?.status) return `${fallback}（HTTP ${e.response.status}）`;
    if (e.message) return e.message;
  }
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

export const authApi = {
  login: (email: string, password: string) =>
    api.post<{ token: string; user: LoginUser }>('/auth/login', { email, password }),
  me: () => {
    const token = getValidStoredToken();
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    return api.get<LoginUser & { auth_required?: boolean }>(`/auth/me${query}`);
  },
  logout: () => {
    const token = getValidStoredToken();
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    return api.post(`/auth/logout${query}`);
  },
  changePassword: (oldPassword: string, newPassword: string) => {
    const token = getValidStoredToken();
    const params = new URLSearchParams({
      old_password: oldPassword,
      new_password: newPassword,
    });
    if (token) {
      params.set('token', token);
    }
    // 后端 change-password 收 query 参数（非 JSON body）
    return api.put(`/auth/change-password?${params.toString()}`);
  },
};

export const projectApi = {
  list: () => api.get<{ projects: Project[] }>('/projects/'),
  create: (name: string) => api.post(`/projects/?name=${encodeURIComponent(name)}`),
  get: (id: string) => api.get(`/projects/${id}`),
  updateStatus: (id: string, status: string) => api.patch(`/projects/${id}/status?status=${status}`),
  delete: (id: string) => api.delete(`/projects/${id}`),
  confirmGate: (id: string, stage: string) => api.post(`/projects/${id}/gate/${stage}`),
  listGates: (id: string) => api.get(`/projects/${id}/gate`),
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
  listDocuments: (projectId: string) => api.get(`/interpret/documents/${projectId}`),
  getDocument: (documentId: string) => api.get(`/interpret/document/${documentId}`),
  getAnalysis: (projectId: string) => api.get<InterpretAnalysisResponse>(`/interpret/analysis/${projectId}`),
  // 解析/解读为后台任务：POST 立即返回 task_id，轮询 getTask 直到完成
  parse: (projectId: string) => api.post<{ task_id: string; task_type: string; already_running: boolean }>(`/interpret/parse/${projectId}`),
  interpret: (projectId: string) => api.post<{ task_id: string; task_type: string; already_running: boolean }>(`/interpret/interpret/${projectId}`),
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
  keyPoints: (projectId: string) =>
    api.post<{ success: boolean; data?: TenderKeyPoints; error?: string; warnings?: string[] }>(
      `/interpret/key-points/${projectId}`,
      {},
      { timeout: 300000 },
    ),
  scoringMatrix: (projectId: string) =>
    api.post<{ success: boolean; data?: ScoringMatrixData; error?: string }>(
      `/interpret/scoring-matrix/${projectId}`,
      {},
      { timeout: 300000 },
    ),
  riskAlert: (projectId: string) =>
    api.post<{ success: boolean; data?: RiskAlertData; error?: string }>(
      `/interpret/risk-alert/${projectId}`,
      {},
      { timeout: 300000 },
    ),
  exportReport: (projectId: string, format: string = 'markdown') =>
    api.post(`/interpret/export/${projectId}?format=${encodeURIComponent(format)}`, null, { responseType: 'blob' }),
};

export interface ChapterInfo {
  id: string;
  title: string;
  status: string;
  mode: string;
  word_count: number;
  sort_order: number;
  has_supplement?: boolean;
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
  generateOutline: (projectId: string, mode: string = 'aligned') =>
    api.post(`/generate/${projectId}/outline?mode=${mode}`),
  // 保存用户在编辑器中修改后的大纲（增删改/重命名/调整属性）
  saveOutline: (projectId: string, nodes: OutlineNode[]) =>
    api.put(`/generate/${projectId}/outline`, { nodes }),
  getOutline: (projectId: string) =>
    api.get<{ success: boolean; has_outline: boolean; outline: Record<string, unknown> | null; mode: string | null; updated_at?: string }>(`/generate/${projectId}/outline`),
  getTaskStatus: (taskId: string) =>
    api.get(`/generate/task/${taskId}`),
  listChapters: (projectId: string) => api.get<{ success: boolean; chapters: ChapterInfo[] }>(`/generate/${projectId}/chapters`),
  // 读取章节已生成正文、补充说明及关联招标要点（重开项目/切换章节自动回显）
  getChapterContent: (projectId: string, chapterId: string) =>
    api.get<{
      success: boolean;
      chapter: ChapterInfo & {
        content: string;
        supplement?: string;
        has_illustration?: boolean;
        chapter_hints?: ChapterHints;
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
      };
    }>(`/generate/${projectId}/content/${chapterId}`, payload),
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
  // POST 流式生成/按建议重写章节正文（支持长文本补充素材与修改建议，不受 URL 长度限制）
  streamChapterPost: async (
    projectId: string,
    chapterId: string,
    payload: {
      mode?: string;
      supplement?: string;
      revision_instruction?: string;
      use_existing_content?: boolean;
      enable_illustration?: boolean;
      illustration_provider?: string;
      illustration_model?: string;
      illustration_size?: string;
      remove_watermark?: boolean;
      illustration_prompt?: string;
    },
    handlers: {
      onChunk: (chunk: string) => void;
      onDone: (meta: { word_count?: number; illustration_saved?: boolean }) => void;
      onError: (err: string) => void;
    },
    signal?: AbortSignal,
  ): Promise<void> => {
    const token = getValidStoredToken();
    let doneCalled = false;
    let errorCalled = false;

    const emitError = (msg: string) => {
      if (!errorCalled && !doneCalled) {
        errorCalled = true;
        handlers.onError(msg);
      }
    };

    const emitDone = (meta: { word_count?: number; illustration_saved?: boolean }) => {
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
            const detail =
              (errJson as { detail?: unknown; error?: unknown }).detail ??
              (errJson as { error?: unknown }).error;
            if (typeof detail === 'string' && detail.trim()) {
              errText = detail.trim();
            } else if (detail !== undefined && detail !== null) {
              errText = JSON.stringify(detail);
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
            done?: boolean;
            word_count?: number;
            illustration_saved?: boolean;
            error?: string;
          };
          if (parsed.error) {
            emitError(String(parsed.error));
            return;
          }
          if (typeof parsed.content === 'string' && parsed.content.length > 0) {
            handlers.onChunk(parsed.content);
          }
          if (parsed.done) {
            emitDone({
              word_count: parsed.word_count,
              illustration_saved: parsed.illustration_saved,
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
        emitDone({});
      }
    } catch (e: unknown) {
      if (
        signal?.aborted ||
        (e instanceof DOMException && e.name === 'AbortError') ||
        (e instanceof Error && e.name === 'AbortError')
      ) {
        return;
      }
      emitError(e instanceof Error ? e.message : '流式生成连接中断');
    }
  },
  saveChapterIllustration: (
    projectId: string,
    chapterId: string,
    payload: { image_url?: string; base64?: string },
  ) => api.put(`/generate/${projectId}/content/${chapterId}/illustration`, payload),
  mandatoryExtract: (projectId: string) =>
    api.post(`/generate/${projectId}/mandatory-extract`),
  getMandatoryExtract: (projectId: string) =>
    api.get<{ success: boolean; has_data: boolean; data: Record<string, unknown> | null }>(
      `/generate/${projectId}/mandatory-extract`,
    ),
  generateStructure: (projectId: string, structureType: string) =>
    api.post(`/generate/${projectId}/structure/${structureType}`),
  scoreCoverage: (projectId: string) =>
    api.get(`/generate/${projectId}/score-coverage`),
  evaluateScoreCoverage: (projectId: string, nodes?: OutlineNode[], autoSave?: boolean) =>
    api.post(`/generate/${projectId}/score-coverage`, { nodes, auto_save: Boolean(autoSave) }),
  exportDocx: (projectId: string, template: string = 'default') =>
    api.get(`/generate/${projectId}/export/docx?template=${encodeURIComponent(template)}`, { responseType: 'blob', timeout: 180000 }),
  exportPdf: (projectId: string, template: string = 'default') =>
    api.get(`/generate/${projectId}/export/pdf?template=${encodeURIComponent(template)}`, { responseType: 'blob', timeout: 300000 }),
  exportPackage: (projectId: string, template: string = 'default', includePdf: boolean = true) =>
    api.get(`/generate/${projectId}/export/package?template=${encodeURIComponent(template)}&include_pdf=${includePdf}`, { responseType: 'blob', timeout: 300000 }),
};

export const checkApi = {
  compliance: (projectId: string) => api.post(`/check/${projectId}/compliance`),
  disqualification: (projectId: string) => api.post(`/check/${projectId}/disqualification`),
  qualification: (projectId: string) => api.post(`/check/${projectId}/qualification`),
  pricing: (projectId: string) => api.post(`/check/${projectId}/pricing`),
  fitScore: (projectId: string) => api.post(`/check/${projectId}/fit-score`),
  selfcheck: (projectId: string) => api.post(`/check/${projectId}/selfcheck`),
  fullCheck: (projectId: string) => api.post(`/check/${projectId}/full-check`, {}, { timeout: 300000 }),
  deposit: (projectId: string) => api.post(`/check/${projectId}/deposit`),
  signature: (projectId: string) => api.post(`/check/${projectId}/signature`),
  validity: (projectId: string) => api.post(`/check/${projectId}/validity`),
  consistency: (projectId: string) => api.post(`/check/${projectId}/consistency`),
  duplicate: (projectId: string) => api.post(`/check/${projectId}/duplicate`),
  mandatoryReq: (projectId: string) => api.post(`/check/${projectId}/mandatory-req`),
  docIntegrity: (projectId: string) => api.post(`/check/${projectId}/doc-integrity`),
  aiTextCheck: (projectId: string) => api.post(`/check/${projectId}/ai-text-check`),
  riskScore: (projectId: string) => api.post(`/check/${projectId}/risk-score`),
  crossCheck: (projectId: string) => api.post(`/check/${projectId}/cross-check`),
  sampleReport: (projectId: string) => api.post(`/check/${projectId}/sample-report`),
  jointBid: (projectId: string) => api.post(`/check/${projectId}/joint-bid`),
  ebidSubmit: (projectId: string) => api.post(`/check/${projectId}/ebid-submit`),
  pricingLogic: (projectId: string) => api.post(`/check/${projectId}/pricing-logic`),
  listReports: (projectId: string) => api.get(`/check/${projectId}/reports`),
  exportReport: (projectId: string, reportId: string, format: string = 'markdown') =>
    api.get(`/check/${projectId}/reports/${reportId}/export?format=${format}`, { responseType: 'blob' }),
  uploadCheck: (bidFile: File, tenderFile: File | null, checkType: string = 'fullCheck', projectId?: string) => {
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
};

export const formatApi = {
  format: (file: File, template: string = 'default', mode: string = 'format') => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/format?template=${encodeURIComponent(template)}&mode=${encodeURIComponent(mode)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  exportPdf: (file: File, template: string = 'default') => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/export-pdf?template=${encodeURIComponent(template)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
    });
  },
  checkFormat: (file: File, template: string = 'default') => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/check-format?template=${encodeURIComponent(template)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  diffFormat: (file: File, template: string = 'default') => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post(`/format/diff-format?template=${encodeURIComponent(template)}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  beautify: (file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post('/format/beautify', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  listTemplates: () => api.get('/format/templates'),
  getTemplate: (name: string) => api.get(`/format/templates/${encodeURIComponent(name)}`),
  saveTemplate: (name: string, config: Record<string, unknown>) => api.put(`/format/templates/${encodeURIComponent(name)}`, config),
  deleteTemplate: (name: string) => api.delete(`/format/templates/${encodeURIComponent(name)}`),
  downloadFile: (path: string) =>
    api.get(`/format/download?path=${encodeURIComponent(path)}`, { responseType: 'blob' }),
};

export const skillApi = {
  list: () => api.get('/skills/'),
  get: (name: string) => api.get(`/skills/${name}`),
  execute: (name: string, parameters: Record<string, unknown>, projectId: string = '') =>
    api.post(`/skills/${name}/execute?project_id=${projectId}`, parameters),
};

export type ModelCapability = 'llm' | 'embedding' | 'image';
export type LlmProtocol = 'openai' | 'openai_responses' | 'anthropic';
export type EmbeddingProtocol = 'openai';
export type ImageProtocol =
  | 'openai_image'
  | 'siliconflow_image'
  | 'volcengine_ark'
  | 'dashscope_image'
  | 'google_imagen'
  | 'builtin_free'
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
  name: string;
  api_base: string;
  api_key?: string;
  llm_protocol: LlmProtocol;
  image_protocol: string;
  capabilities: ModelCapability[];
  models?: Partial<ModelProviderModels>;
  enabled?: boolean;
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
  extra?: Record<string, unknown>;
}

export interface ModelProviderMutationResponse {
  success: boolean;
  provider: ModelProviderItem;
  error?: string;
}

export interface FetchProviderModelsRequest {
  api_base?: string;
  api_key?: string;
  llm_protocol?: LlmProtocol;
  kind?: 'all' | 'llm' | 'embedding' | 'image';
}

export interface FetchProviderModelsResponse {
  success: boolean;
  models: ModelProviderModels;
  raw_total: number;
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
}

export interface TestModelBindingResponse {
  success: boolean;
  message?: string;
  response?: string;
  dimension?: number;
  image_url?: string;
  base64?: string;
  error?: string;
}

export interface AgentModelConfig {
  name: string;
  display_name: string;
  description: string;
  provider_id?: string;
  model: string;
  temperature: number;
  max_tokens: number;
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
  mode: 'api';
  protocol: EmbeddingProtocol;
  api_base: string;
  models: string[];
}

export interface EmbeddingConfigResponse {
  mode: 'api';
  protocol: EmbeddingProtocol;
  model: string;
  api_base: string;
  has_api_key: boolean;
  api_key_masked: string;
  presets: EmbeddingPresetInfo[];
}

export interface SaveEmbeddingConfigRequest {
  mode: 'api';
  protocol: EmbeddingProtocol;
  model: string;
  api_base?: string;
  api_key?: string;
  clear_api_key?: boolean;
}

export interface SaveEmbeddingConfigResponse {
  success: boolean;
  mode: 'api';
  protocol?: EmbeddingProtocol;
  model: string;
  api_base: string;
  has_api_key: boolean;
  api_key_masked?: string;
  error?: string;
}

export interface TestEmbeddingRequest {
  mode?: 'api';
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

export const llmApi = {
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
  getUsage: () => api.get('/llm/usage'),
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

export interface TenderSourceSpec {
  id: string;
  name: string;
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
}

export interface TenderCatalogResponse {
  nets: TenderNetSpec[];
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
  category?: string;
  task_id?: string;
  page?: number;
  page_size?: number;
}

export interface TenderNoticeSearchResponse {
  total: number;
  page: number;
  page_size: number;
  items: TenderNoticeItem[];
}

export interface DirectCrawlRequest {
  source_ids?: string[];
  biz_nets?: string[];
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
  lookback_hours?: number;
  max_pages?: number;
  interval_minutes?: number;
  enabled: boolean;
  last_run_at?: string | null;
  created_at?: string | null;
}

export interface MonitorTaskCreateRequest {
  name: string;
  keywords: string;
  exclude_keywords?: string;
  must_contain_keywords?: string;
  sites?: string[];
  biz_nets?: string[];
  lookback_hours?: number;
  max_pages?: number;
  interval_minutes?: number;
}

export interface MonitorTaskUpdateRequest {
  enabled?: boolean;
  name?: string;
  keywords?: string;
  exclude_keywords?: string;
  must_contain_keywords?: string;
  sites?: string[];
  biz_nets?: string[];
  lookback_hours?: number;
  max_pages?: number;
  interval_minutes?: number;
}

export const newsApi = {
  listTasks: () => api.get<{ tasks: MonitorTaskItem[] }>('/news/tasks'),
  createTask: (data: MonitorTaskCreateRequest) => api.post('/news/tasks', data),
  updateTask: (id: string, data: MonitorTaskUpdateRequest) => api.patch(`/news/tasks/${id}`, data),
  deleteTask: (id: string) => api.delete(`/news/tasks/${id}`),
  runTask: (id: string) => api.post(`/news/tasks/${id}/run`, {}, { timeout: 180000 }),
  semanticFilter: (taskId: string, companyProfile: string = '', threshold: number = 0.6) => {
    const query =
      companyProfile.length <= 300
        ? `company_profile=${encodeURIComponent(companyProfile)}&threshold=${threshold}`
        : `threshold=${threshold}`;
    return api.post(
      `/news/tasks/${taskId}/semantic-filter?${query}`,
      { company_profile: companyProfile, threshold },
      { timeout: 180000 },
    );
  },
  listResults: (taskId: string) => api.get(`/news/tasks/${taskId}/results`),
  todayHot: (category: string = 'all', limit: number = 50) =>
    api.get(`/news/today-hot?category=${category}&limit=${limit}`),
  refreshHot: () => api.post('/news/refresh-hot', {}, { timeout: 180000 }),
  getCatalog: () => api.get<TenderCatalogResponse>('/news/catalog'),
  resetBreaker: (sourceId?: string) =>
    api.post<{ success: boolean }>('/news/breaker/reset', { source_id: sourceId ?? null }),
  directCrawl: (data: DirectCrawlRequest) =>
    api.post<DirectCrawlResponse>('/news/crawl', data, { timeout: 180000 }),
  searchNotices: (params: TenderNoticeSearchParams) =>
    api.get<TenderNoticeSearchResponse>('/news/notices', { params }),
  getNoticeDetail: (id: string) => api.get<{ notice: TenderNoticeItem }>(`/news/notices/${id}`),
  createManualNotice: (data: CreateManualNoticeRequest) =>
    api.post<{ success: boolean; duplicate?: boolean; notice: TenderNoticeItem }>('/news/notices', data),
  updateNotice: (id: string, data: UpdateNoticeRequest) =>
    api.patch<{ success: boolean; notice: TenderNoticeItem }>(`/news/notices/${id}`, data),
  deleteNotice: (id: string) => api.delete<{ success: boolean }>(`/news/notices/${id}`),
  convertToProject: (id: string, data?: { project_name?: string; download_attachments?: boolean }) =>
    api.post<ConvertToProjectResponse>(`/news/notices/${id}/to-project`, data || {}, { timeout: 180000 }),
};

export const knowledgeApi = {
  list: () => api.get<{ knowledge_bases: KnowledgeBaseItem[] }>('/knowledge/'),
  create: (data: { name: string; embedding_model?: string }) =>
    api.post<{ id: string; name: string; collection_name: string }>('/knowledge/', data),
  delete: (id: string) => api.delete<{ success: boolean }>(`/knowledge/${id}`),
  upload: (id: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post<KnowledgeUploadResponse>(`/knowledge/${id}/upload`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
    });
  },
  search: (id: string, query: string, topK: number = 5) =>
    api.post<{ results: KnowledgeSearchResult[] }>(
      `/knowledge/${id}/search?query=${encodeURIComponent(query)}&top_k=${topK}`,
    ),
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
  createUser: (data: { email: string; name: string; password: string }) => api.post('/rbac/users', data),
  updateUser: (id: string, data: { name?: string; email?: string }) => api.put(`/rbac/users/${id}`, data),
  deleteUser: (id: string) => api.delete(`/rbac/users/${id}`),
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
}

export interface AiImageGenerateResponse {
  success: boolean;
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
  };
  error?: string;
}

export const aiImageApi = {
  generate: (
    promptOrPayload: string | AiImageGenerateRequest,
    provider: string = 'default',
    imageSize: string = 'landscape_16_9',
    removeWatermark?: boolean,
  ) => {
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
    return api.post<AiImageGenerateResponse>('/ai-image/generate', payload, { timeout: 120000 });
  },
  listProviders: () => api.get<AiImageProvidersResponse>('/ai-image/providers'),
  saveConfig: (provider: string, apiKey: string) => api.put('/ai-image/config', { provider, api_key: apiKey }),
};

export default api;
