import type { AccentTone } from '@/lib/tone';
import type { TemplateFillField, TemplateFillResponse } from '@/services/api';

export type TemplateFillStatusFilter = 'all' | 'filled' | 'unfilled';

export type TemplateSourceBadgeVariant = AccentTone;

export type TemplateFillVersionSource = 'initial' | 'manual_edit' | 'ai_refill';

export interface TemplateFillVersion {
  version_id: string;
  version_no: number;
  source: TemplateFillVersionSource;
  note: string;
  changed_field_ids: string[];
  changed_field_labels?: string[];
  values_snapshot: Record<string, string>;
  filled_count?: number;
  total_fields?: number;
  created_at: string;
}

export interface TemplateFillVersionsResponse {
  session_id: string;
  current_version_id: string;
  current_version_no: number;
  version_count: number;
  versions: TemplateFillVersion[];
}

export interface TemplateFillIterativeResponse extends TemplateFillResponse {
  current_version_id?: string;
  current_version_no?: number;
  version_count?: number;
  versions?: TemplateFillVersion[];
  refilled_field_ids?: string[];
  locked_field_count?: number;
}

export const REFILL_INSTRUCTION_PRESETS: readonly string[] = [
  '精简至80字以内',
  '突出政企云安全资质',
  '改为表格化要点表述',
  '结合知识库补充完整依据',
];

const SECTION_TYPE_LABELS: Record<string, string> = {
  table_kv: '表单键值',
  table_row: '表格行项',
  paragraph_blank: '段落填空',
  inline_placeholder: '行内占位',
};

export function getSectionTypeLabel(sectionType?: string | null): string {
  const key = String(sectionType || '').trim().toLowerCase();
  if (!key) return '模板字段';
  return SECTION_TYPE_LABELS[key] || String(sectionType).trim();
}

export function getSourceBadgeMeta(source?: string | null): {
  label: string;
  variant: TemplateSourceBadgeVariant;
} {
  const text = String(source || '').trim();
  if (!text || text === '未匹配' || text === '无' || text === 'none') {
    return { label: '待人工补充', variant: 'neutral' };
  }
  if (/ai|定向|优化/i.test(text)) {
    return { label: text, variant: 'violet' };
  }
  if (/企业|档案|基础信息|本地/.test(text)) {
    return { label: text, variant: 'primary' };
  }
  if (/知识库|rag|文档/i.test(text)) {
    return { label: text, variant: 'teal' };
  }
  if (/人工|手动|编辑|用户/.test(text)) {
    return { label: text, variant: 'violet' };
  }
  if (/规则|推断|默认/.test(text)) {
    return { label: text, variant: 'success' };
  }
  return { label: text, variant: 'neutral' };
}

export function getVersionSourceMeta(source?: string | null): {
  label: string;
  variant: TemplateSourceBadgeVariant;
} {
  switch (String(source || '').trim().toLowerCase()) {
    case 'initial':
      return { label: '初始填充', variant: 'primary' };
    case 'manual_edit':
      return { label: '人工编辑', variant: 'teal' };
    case 'ai_refill':
      return { label: 'AI 定向优化', variant: 'violet' };
    default:
      return { label: '版本快照', variant: 'neutral' };
  }
}

/** 计算与服务端已保存值存在差异的字段更新表，仅提交实际变更项 */
export function computeTemplateFillDirtyUpdates(
  fields: readonly TemplateFillField[],
  editedValues: Readonly<Record<string, string>>,
): Record<string, string> {
  const updates: Record<string, string> = {};
  for (const field of fields) {
    if (!(field.field_id in editedValues)) continue;
    const nextVal = editedValues[field.field_id];
    const baseVal = field.filled_value ?? '';
    if (nextVal !== baseVal) {
      updates[field.field_id] = nextVal;
    }
  }
  return updates;
}

/** 按状态（服务端状态，避免编辑中行突然消失）与关键词筛选字段列表 */
export function filterTemplateFillFields(
  fields: readonly TemplateFillField[],
  statusFilter: TemplateFillStatusFilter,
  keyword: string,
  editedValues?: Readonly<Record<string, string>>,
): TemplateFillField[] {
  const q = keyword.trim().toLowerCase();
  return fields.filter((field) => {
    if (statusFilter !== 'all' && field.status !== statusFilter) {
      return false;
    }
    if (!q) return true;
    const effectiveValue =
      editedValues && field.field_id in editedValues
        ? editedValues[field.field_id]
        : field.filled_value || '';
    const haystack = [
      field.label,
      field.location,
      field.source,
      field.evidence || '',
      getSectionTypeLabel(field.section_type),
      effectiveValue,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/** 判断字段编辑控件是否适合用多行文本域 */
export function shouldUseMultilineFieldInput(field: TemplateFillField, currentValue: string): boolean {
  if (currentValue.includes('\n') || currentValue.length > 60) return true;
  if (field.section_type === 'table_row' && currentValue.length > 36) return true;
  if (/说明|描述|简介|范围|方案|业绩|备注|内容|响应|承诺/.test(field.label)) {
    return currentValue.length > 24 || field.section_type === 'paragraph_blank';
  }
  return false;
}

/** 构造定向重填/版本回退时附带给后端的未保存当前值表（先同步锁定最新手改值） */
export function buildCurrentValuesForRefill(
  fields: readonly TemplateFillField[],
  editedValues: Readonly<Record<string, string>>,
): Record<string, string> {
  return computeTemplateFillDirtyUpdates(fields, editedValues);
}

/**
 * 定向重填完成后合并前端本地编辑态：
 * - 被 AI 重填更新的字段立即清理脏态以展示最新生成值；
 * - 已被后端同步锁定的手改字段（与返回服务端值一致）清理脏态；
 * - 若用户在请求期间继续编辑了其他非目标字段且与返回值存在差异，则保留该并发本地编辑不丢失。
 */
export function reconcileEditedValuesAfterRefill(
  previousEdited: Readonly<Record<string, string>>,
  nextFields: readonly TemplateFillField[],
  refilledFieldIds: readonly string[],
): Record<string, string> {
  const refilledSet = new Set(refilledFieldIds);
  const nextValueById = new Map<string, string>();
  for (const field of nextFields) {
    nextValueById.set(field.field_id, field.filled_value ?? '');
  }

  const nextEdited: Record<string, string> = {};
  for (const [fieldId, localVal] of Object.entries(previousEdited)) {
    if (refilledSet.has(fieldId)) continue;
    if (!nextValueById.has(fieldId)) continue;
    const serverVal = nextValueById.get(fieldId) ?? '';
    if (localVal.trim() !== serverVal.trim()) {
      nextEdited[fieldId] = localVal;
    }
  }
  return nextEdited;
}

/** 切换单个字段的批量优化勾选状态 */
export function toggleSelectedFieldId(
  selectedIds: readonly string[],
  fieldId: string,
  checked?: boolean,
): string[] {
  const exists = selectedIds.includes(fieldId);
  const shouldSelect = checked === undefined ? !exists : checked;
  if (shouldSelect) {
    return exists ? [...selectedIds] : [...selectedIds, fieldId];
  }
  return exists ? selectedIds.filter((id) => id !== fieldId) : [...selectedIds];
}

/** 按当前可见字段列表批量新增、移除或替换勾选项 */
export function selectVisibleFieldIds(
  selectedIds: readonly string[],
  visibleFields: readonly TemplateFillField[],
  mode: 'add' | 'remove' | 'replace',
): string[] {
  const visibleIds = visibleFields.map((f) => f.field_id);
  if (mode === 'replace') {
    return Array.from(new Set(visibleIds));
  }
  if (mode === 'add') {
    const merged = new Set(selectedIds);
    for (const id of visibleIds) merged.add(id);
    return Array.from(merged);
  }
  const removeSet = new Set(visibleIds);
  return selectedIds.filter((id) => !removeSet.has(id));
}

/** 剔除不再存在于最新字段列表中的失效勾选 ID */
export function pruneSelectedFieldIds(
  selectedIds: readonly string[],
  fields: readonly TemplateFillField[],
): string[] {
  const validSet = new Set(fields.map((f) => f.field_id));
  return selectedIds.filter((id) => validSet.has(id));
}

/** 按轮次号降序排列历史版本（最新轮置顶），不修改原数组 */
export function sortVersionsNewestFirst(
  versions: readonly TemplateFillVersion[],
): TemplateFillVersion[] {
  return [...versions].sort((a, b) => b.version_no - a.version_no);
}

/** 解析当前激活版本元数据（兜底处理缺省/旧快照场景） */
export function getCurrentVersionMeta(
  versions: readonly TemplateFillVersion[],
  currentVersionId?: string | null,
  currentVersionNo?: number | null,
): {
  versionId: string;
  versionNo: number;
  totalCount: number;
  current: TemplateFillVersion | null;
} {
  const list = Array.isArray(versions) ? versions : [];
  const totalCount = list.length;
  if (totalCount === 0) {
    return {
      versionId: String(currentVersionId || ''),
      versionNo: Math.max(1, Number(currentVersionNo || 1)),
      totalCount: 0,
      current: null,
    };
  }
  const byId = currentVersionId
    ? list.find((v) => v.version_id === currentVersionId) || null
    : null;
  if (byId) {
    return {
      versionId: byId.version_id,
      versionNo: byId.version_no,
      totalCount,
      current: byId,
    };
  }
  const sorted = sortVersionsNewestFirst(list);
  const latest = sorted[0];
  return {
    versionId: latest.version_id,
    versionNo: currentVersionNo && currentVersionNo > 0 ? currentVersionNo : latest.version_no,
    totalCount,
    current: latest,
  };
}

/** 从接口响应中提取规范化版本栈状态 */
export function extractIterativeVersionState(
  data: TemplateFillIterativeResponse | null | undefined,
): {
  versions: TemplateFillVersion[];
  currentVersionId: string;
  currentVersionNo: number;
} {
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  const meta = getCurrentVersionMeta(
    versions,
    data?.current_version_id,
    data?.current_version_no,
  );
  return {
    versions,
    currentVersionId: meta.versionId,
    currentVersionNo: meta.versionNo,
  };
}

/** 解析某轮历史版本所修改字段的人类可读标签列表 */
export function resolveVersionChangedLabels(
  version: TemplateFillVersion,
  fields: readonly TemplateFillField[],
): string[] {
  if (Array.isArray(version.changed_field_labels) && version.changed_field_labels.length > 0) {
    return version.changed_field_labels;
  }
  const labelById = new Map(fields.map((f) => [f.field_id, f.label || f.field_id]));
  return (version.changed_field_ids || []).map((id) => labelById.get(id) || id);
}

/** 格式化版本时间戳为紧凑可读文本 */
export function formatVersionTimestamp(iso?: string | null): string {
  const raw = String(iso || '').trim();
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) {
    return raw.slice(0, 19).replace('T', ' ');
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}
