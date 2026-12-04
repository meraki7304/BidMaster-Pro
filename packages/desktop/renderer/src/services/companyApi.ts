import api, { getApiBase, getApiErrorMessage, getValidStoredToken } from './api';
import {
  buildAssetPageUrl,
  FALLBACK_ADVISOR_EXAMPLES,
  FALLBACK_PLACEHOLDER_SPECS,
  FALLBACK_STANDARD_ASSET_SLOTS,
  normalizeAdvisorExamples,
  normalizeAssetSlotMeta,
  normalizePlaceholderSpec,
  type AdvisorExampleItem,
  type AssetSlotMeta,
  type AssistantChatRequest,
  type AssistantChatResponse,
  type CompanyAsset,
  type CompanyAssetUpdate,
  type CompanyProfile,
  type CompanyProfileUpsert,
  type PlacementAdviseRequest,
  type PlacementAdviseResponse,
  type PlaceholderSpec,
  type ProjectAssistantChatRequest,
  type ProjectAssistantChatResponse,
  type ProjectAssistantHistoryResponse,
  type UploadCompanyAssetPayload,
} from '../components/company/companyHelpers';

export * from '../components/company/companyHelpers';
export { getApiErrorMessage };

export interface CompanyMetaResponse {
  slots: AssetSlotMeta[];
  placeholders: PlaceholderSpec[];
  advisor_examples: AdvisorExampleItem[];
}

export interface CompanyProfilesListResponse {
  profiles: CompanyProfile[];
  default_profile_id?: string | null;
}

export interface CompanyProfileDetailResponse {
  profile: CompanyProfile;
  assets: CompanyAsset[];
}

export interface CompanyAssetsListResponse {
  assets: CompanyAsset[];
}

export interface CompanyAssetMutationResponse {
  success: boolean;
  asset: CompanyAsset;
  source_page_count?: number;
  selected_page_range?: string;
}

export const companyApi = {
  async getMeta(): Promise<CompanyMetaResponse> {
    const res = await api.get<Record<string, unknown>>('/company/meta');
    const data = res.data || {};

    const rawSlots = Array.isArray(data.slots)
      ? data.slots
      : data.slots && typeof data.slots === 'object'
        ? Object.entries(data.slots as Record<string, unknown>).map(([k, v]) =>
            v && typeof v === 'object'
              ? { slot_key: k, ...(v as Record<string, unknown>) }
              : { slot_key: k, label: String(v ?? k) },
          )
        : [];

    const normalizedSlots = rawSlots
      .map((item) =>
        item && typeof item === 'object' ? normalizeAssetSlotMeta(item as Record<string, unknown>) : null,
      )
      .filter((item): item is AssetSlotMeta => item !== null);

    const rawPlaceholders = Array.isArray(data.placeholders)
      ? data.placeholders
      : data.placeholders && typeof data.placeholders === 'object'
        ? Object.entries(data.placeholders as Record<string, unknown>).map(([k, v]) =>
            v && typeof v === 'object'
              ? { key: k, ...(v as Record<string, unknown>) }
              : { key: k, label: String(v ?? k) },
          )
        : [];

    const normalizedPlaceholders = rawPlaceholders
      .map((item) =>
        item && typeof item === 'object' ? normalizePlaceholderSpec(item as Record<string, unknown>) : null,
      )
      .filter((item): item is PlaceholderSpec => item !== null);

    return {
      slots: normalizedSlots.length > 0 ? normalizedSlots : FALLBACK_STANDARD_ASSET_SLOTS,
      placeholders:
        normalizedPlaceholders.length > 0 ? normalizedPlaceholders : FALLBACK_PLACEHOLDER_SPECS,
      advisor_examples: normalizeAdvisorExamples(data.advisor_examples ?? FALLBACK_ADVISOR_EXAMPLES),
    };
  },

  listProfiles: () => api.get<CompanyProfilesListResponse>('/company/profiles'),

  createProfile: (payload: CompanyProfileUpsert) =>
    api.post<{ success?: boolean; profile?: CompanyProfile } & Partial<CompanyProfile>>(
      '/company/profiles',
      payload,
    ),

  getProfile: (profileId: string) =>
    api.get<CompanyProfileDetailResponse>(`/company/profiles/${encodeURIComponent(profileId)}`),

  updateProfile: (profileId: string, payload: CompanyProfileUpsert) =>
    api.put<{ success?: boolean; profile?: CompanyProfile } & Partial<CompanyProfile>>(
      `/company/profiles/${encodeURIComponent(profileId)}`,
      payload,
    ),

  deleteProfile: (profileId: string) =>
    api.delete<{ success?: boolean; deleted_id?: string; default_profile_id?: string | null }>(
      `/company/profiles/${encodeURIComponent(profileId)}`,
    ),

  setDefaultProfile: (profileId: string) =>
    api.post<{ success?: boolean; profile?: CompanyProfile; default_profile_id?: string }>(
      `/company/profiles/${encodeURIComponent(profileId)}/set-default`,
    ),

  listAssets: (profileId: string) =>
    api.get<CompanyAssetsListResponse>(`/company/profiles/${encodeURIComponent(profileId)}/assets`),

  uploadAsset: (profileId: string, payload: UploadCompanyAssetPayload) => {
    const formData = new FormData();
    formData.append('file', payload.file);
    formData.append('slot_key', payload.slot_key);
    if (payload.title !== undefined) formData.append('title', payload.title);
    if (payload.cert_no !== undefined) formData.append('cert_no', payload.cert_no);
    if (payload.issued_by !== undefined) formData.append('issued_by', payload.issued_by);
    if (payload.issue_date !== undefined) formData.append('issue_date', payload.issue_date);
    if (payload.expires_at !== undefined) formData.append('expires_at', payload.expires_at);
    if (payload.is_sensitive !== undefined) {
      formData.append('is_sensitive', payload.is_sensitive ? 'true' : 'false');
    }
    if (payload.notes !== undefined) formData.append('notes', payload.notes);
    if (payload.replace_existing !== undefined) {
      formData.append('replace_existing', payload.replace_existing ? 'true' : 'false');
    }
    if (payload.page_range !== undefined && payload.page_range.trim()) {
      formData.append('page_range', payload.page_range.trim());
    }

    return api.post<CompanyAssetMutationResponse>(
      `/company/profiles/${encodeURIComponent(profileId)}/assets`,
      formData,
      {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 180000,
      },
    );
  },

  updateAsset: (assetId: string, payload: CompanyAssetUpdate) =>
    api.patch<CompanyAssetMutationResponse>(
      `/company/assets/${encodeURIComponent(assetId)}`,
      payload,
    ),

  deleteAsset: (assetId: string) =>
    api.delete<{ success?: boolean; deleted_id?: string }>(
      `/company/assets/${encodeURIComponent(assetId)}`,
    ),

  getAssetPageUrl: (assetId: string, pageNo: number = 1, cacheBust?: string | number): string =>
    buildAssetPageUrl(getApiBase(), assetId, pageNo, getValidStoredToken(), cacheBust),

  /**
   * 仅发送自然语言或本地提取的文件元数据（文件名/后缀/大小），严禁上传文件字节内容。
   */
  advisePlacement: (payload: PlacementAdviseRequest) =>
    api.post<PlacementAdviseResponse>('/company/placement-advise', {
      query: payload.query ?? '',
      filename: payload.filename ?? '',
      file_ext: payload.file_ext ?? '',
      file_size: payload.file_size ?? null,
      is_scanned_hint: payload.is_scanned_hint ?? null,
      use_llm: payload.use_llm ?? true,
    }),

  /**
   * 全局 BidMaster AI 帮助助手（纯文本 + 当前页面/页签上下文，严禁上传文件）。
   */
  assistantChat: (payload: AssistantChatRequest) =>
    api.post<AssistantChatResponse>('/assistant/chat', {
      message: payload.message,
      history: payload.history ?? [],
      current_route: payload.current_route ?? '',
      current_tab: payload.current_tab ?? '',
      use_llm: payload.use_llm ?? true,
    }),

  /**
   * 项目级跨阶段 AI 助手（融合招标文件原文核验 + 大纲/正文/合规实时对标诊断）。
   */
  projectAssistantChat: (projectId: string, payload: ProjectAssistantChatRequest) =>
    api.post<ProjectAssistantChatResponse>(
      `/assistant/project-chat/${encodeURIComponent(projectId)}`,
      {
        message: payload.message,
        history: payload.history ?? [],
        current_route: payload.current_route ?? '',
        current_tab: payload.current_tab ?? '',
        active_chapter_id: payload.active_chapter_id ?? '',
        active_chapter_title: payload.active_chapter_title ?? '',
        current_outline: payload.current_outline ?? null,
        current_chapter_content: payload.current_chapter_content ?? '',
        selected_sub_node_ids: payload.selected_sub_node_ids ?? [],
        current_chapter_supplement: payload.current_chapter_supplement ?? '',
        save_history: payload.save_history ?? true,
      },
      { timeout: 180000 },
    ),

  /**
   * 获取指定项目的跨阶段 AI 助手问答历史记录。
   */
  getProjectAssistantHistory: (projectId: string) =>
    api.get<ProjectAssistantHistoryResponse>(
      `/assistant/project-history/${encodeURIComponent(projectId)}`,
    ),

  /**
   * 清空指定项目的跨阶段 AI 助手问答历史记录。
   */
  clearProjectAssistantHistory: (projectId: string) =>
    api.delete<{ success?: boolean; project_id?: string; cleared_count?: number }>(
      `/assistant/project-history/${encodeURIComponent(projectId)}`,
    ),
};
