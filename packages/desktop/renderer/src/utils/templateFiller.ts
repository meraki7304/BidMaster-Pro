import type { AccentTone } from '@/lib/tone';
import type { TemplateFillField } from '@/services/api';

export type TemplateFillStatusFilter = 'all' | 'filled' | 'unfilled';

export type TemplateSourceBadgeVariant = AccentTone;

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
