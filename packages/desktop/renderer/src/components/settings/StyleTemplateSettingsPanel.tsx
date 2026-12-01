import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  BookOpen,
  Save,
  Plus,
  Trash2,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Copy,
  Info,
  CheckCircle,
  AlertTriangle,
  RefreshCw,
  Loader2,
  SlidersHorizontal,
} from 'lucide-react';
import { formatApi, getApiErrorMessage } from '../../services/api';
import { useAppStore } from '../../stores/appStore';
import { hasPermission } from '../../utils/permissions';
import { useResponsive } from '../../hooks/useResponsive';

export interface StyleTemplateItem {
  name: string;
  description: string;
}

interface ConfigField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'checkbox';
  options?: string[];
  optionLabels?: Record<string, string>;
  step?: number;
  min?: number;
  max?: number;
  unit?: string;
  hint?: string;
  /** 标记为字号字段，自动提供常用中文字号（小二/三号/四号/小四/五号）快捷对照选择 */
  isFontSize?: boolean;
}

interface ConfigSubSection {
  title?: string;
  fields: ConfigField[];
}

interface ConfigGroup {
  key: string;
  label: string;
  description: string;
  tier: 'common' | 'advanced';
  sections: ConfigSubSection[];
}

const FONT_OPTIONS = [
  '方正小标宋简体', '黑体', '宋体', '仿宋', '楷体', '仿宋_GB2312', '楷体_GB2312',
  '华文中宋', '华文楷体', '华文仿宋', '微软雅黑', '等线',
  'Times New Roman', 'Arial', 'Calibri', 'Cambria',
];

const CHINESE_FONT_SIZE_PRESETS: Array<{ label: string; pt: number }> = [
  { label: '二号 (22磅)', pt: 22 },
  { label: '小二 (18磅)', pt: 18 },
  { label: '三号 (16磅)', pt: 16 },
  { label: '小三 (15磅)', pt: 15 },
  { label: '四号 (14磅)', pt: 14 },
  { label: '小四 (12磅)', pt: 12 },
  { label: '五号 (10.5磅)', pt: 10.5 },
  { label: '小五 (9磅)', pt: 9 },
];

const ALIGN_OPTIONS = ['居中', '左对齐', '右对齐', '纯数字居中', '无页码'];
const LINE_SPACING_MODE_OPTIONS = ['固定值(磅)', '最小值', '多倍行距'];
const HEADING_NUMBER_FORMAT_OPTIONS = [
  'decimal',
  'decimal_paren',
  'chinese',
  'chinese_paren',
  'mixed',
  'letter',
  'none',
];

const HEADING_NUMBER_FORMAT_LABELS: Record<string, string> = {
  decimal: '数字编号 (1. / 1.1 / 1.1.1)',
  decimal_paren: '数字括号 (1) / 1.1) / 1.1.1)',
  chinese: '中文编号 (一、/（一）/ 1.)',
  chinese_paren: '中文括号 （一）/ （二）',
  mixed: '混合编号 (一、/ 1.1 / 1.1.1)',
  letter: '字母编号 (A. / B. / a. / b.)',
  none: '无编号（仅按样式识别）',
};

export const DEFAULT_TEMPLATE_NAME = '通用标准标书';
export const BUILTIN_TEMPLATES = [
  '通用标准标书',
  '政府采购标书',
  '工程建设标书',
  '技术标暗标',
  '信息化现代标书',
];
export const FALLBACK_TEMPLATES: StyleTemplateItem[] = [
  { name: '通用标准标书', description: '仿宋小四正文+黑体标题+五号表格，通用商务与技术标规范' },
  { name: '政府采购标书', description: 'GB/T 9704公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范' },
  { name: '工程建设标书', description: '宋体紧凑正文(23磅)+黑体标题+五号宽表小五页码，施工组织与工程规范' },
  { name: '技术标暗标', description: '全篇黑体+宋体+固定28磅+无页码+自动脱敏去封面去页眉，盲评防废标专用' },
  { name: '信息化现代标书', description: '全套微软雅黑+Arial+11pt正文22磅行距+10pt紧凑表，软件/算力电子标规范' },
];

const CONFIG_GROUPS: ConfigGroup[] = [
  // ========== 常用版式速调（默认展开，满足 90% 招投标排版调整需求） ==========
  {
    key: 'common_body',
    label: '正文与行距（最常用）',
    description: '正文字体、常用中文字号（小四/四号/五号）与段落行距',
    tier: 'common',
    sections: [
      {
        fields: [
          { key: 'body_font', label: '正文字体', type: 'select', options: FONT_OPTIONS },
          { key: 'body_size', label: '正文字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36, isFontSize: true },
          { key: 'line_spacing', label: '正文行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          { key: 'line_spacing_mode', label: '行距模式', type: 'select', options: LINE_SPACING_MODE_OPTIONS },
          { key: 'normalize_punctuation', label: '中英文标点符号自动规范化', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'common_headings',
    label: '文件标题与一至三级标题',
    description: '封面/文首标题与核心章节三级标题的字体、中文字号与编号',
    tier: 'common',
    sections: [
      {
        title: '文件标题与编号风格',
        fields: [
          { key: 'title_font', label: '文件标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'title_size', label: '文件标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'title_line_spacing', label: '文件标题行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          {
            key: 'heading_number_format',
            label: '标题编号格式',
            type: 'select',
            options: HEADING_NUMBER_FORMAT_OPTIONS,
            optionLabels: HEADING_NUMBER_FORMAT_LABELS,
          },
        ],
      },
      {
        title: '一至三级标题样式',
        fields: [
          { key: 'h1_font', label: '一级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h1_size', label: '一级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h1_bold', label: '一级标题加粗', type: 'checkbox' },
          { key: 'h2_font', label: '二级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h2_size', label: '二级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h2_bold', label: '二级标题加粗', type: 'checkbox' },
          { key: 'h3_font', label: '三级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h3_size', label: '三级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h3_bold', label: '三级标题加粗', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'common_page',
    label: '页面边距、页码与暗标脱敏',
    description: 'A4 纸张边距、页码对齐方式以及技术标盲评脱敏开关',
    tier: 'common',
    sections: [
      {
        fields: [
          { key: 'margin_top', label: '上边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'margin_bottom', label: '下边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'margin_left', label: '左边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'margin_right', label: '右边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'page_number_align', label: '页码对齐方式', type: 'select', options: ALIGN_OPTIONS },
          { key: 'force_a4', label: '强制 A4 纸张规格', type: 'checkbox' },
          { key: 'strip_metadata', label: '暗标脱敏（清空页眉与文档作者属性）', type: 'checkbox' },
        ],
      },
    ],
  },

  // ========== 更多精细排版参数（默认折叠，低频专业参数） ==========
  {
    key: 'adv_subheadings',
    label: '副题、大纲与四至八级标题',
    description: '副标题样式、Word 导航窗格大纲及四至八级细分标题字体字号',
    tier: 'advanced',
    sections: [
      {
        title: '副题与大纲设置',
        fields: [
          { key: 'subtitle_font', label: '副题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'subtitle_size', label: '副题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'subtitle_line_spacing', label: '副题行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          { key: 'set_outline', label: '自动设置 Word 文档大纲级别', type: 'checkbox' },
        ],
      },
      {
        title: '四至八级标题样式',
        fields: [
          { key: 'h4_font', label: '四级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h4_size', label: '四级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h4_bold', label: '四级标题加粗', type: 'checkbox' },
          { key: 'h5_font', label: '五级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h5_size', label: '五级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h5_bold', label: '五级标题加粗', type: 'checkbox' },
          { key: 'h6_font', label: '六级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h6_size', label: '六级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h6_bold', label: '六级标题加粗', type: 'checkbox' },
          { key: 'h7_font', label: '七级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h7_size', label: '七级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h7_bold', label: '七级标题加粗', type: 'checkbox' },
          { key: 'h8_font', label: '八级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h8_size', label: '八级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'h8_bold', label: '八级标题加粗', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'adv_heading_spacing',
    label: '各级标题段前 / 段后间距',
    description: '控制一级至五级标题上下的留白间距（磅）',
    tier: 'advanced',
    sections: [
      {
        fields: [
          { key: 'h1_space_before', label: '一级标题段前 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h1_space_after', label: '一级标题段后 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h2_space_before', label: '二级标题段前 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h2_space_after', label: '二级标题段后 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h3_space_before', label: '三级标题段前 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h3_space_after', label: '三级标题段后 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h4_space_before', label: '四级标题段前 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h4_space_after', label: '四级标题段后 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h5_space_before', label: '五级标题段前 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
          { key: 'h5_space_after', label: '五级标题段后 (磅)', type: 'number', step: 0.5, min: 0, max: 72 },
        ],
      },
    ],
  },
  {
    key: 'adv_paragraph_indent',
    label: '段落精细缩进与英文字体',
    description: '左右缩进、英文字体独立控制、四/五级标题缩进与冒号前加粗',
    tier: 'advanced',
    sections: [
      {
        fields: [
          { key: 'left_indent_cm', label: '正文左缩进 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'right_indent_cm', label: '正文右缩进 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'english_font', label: '英文及数字字体', type: 'select', options: FONT_OPTIONS },
          { key: 'use_custom_english_font', label: '启用独立英文字体', type: 'checkbox' },
          {
            key: 'indent_h4',
            label: '四级标题缩进量 (twips)',
            type: 'number',
            step: 10,
            min: 0,
            max: 2000,
            hint: 'Word 内部单位：20 twips = 1 磅，420 ≈ 缩进 2 个汉字',
          },
          {
            key: 'indent_h5',
            label: '五级标题缩进量 (twips)',
            type: 'number',
            step: 10,
            min: 0,
            max: 2000,
            hint: 'Word 内部单位：20 twips = 1 磅，420 ≈ 缩进 2 个汉字',
          },
          { key: 'bold_before_colon', label: '段落冒号前引导词自动加粗', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'adv_table_footer',
    label: '页码细节、表格样式与图表附件',
    description: '页码字号页脚距、表格边框列宽与图表附件标题格式',
    tier: 'advanced',
    sections: [
      {
        title: '页码字体与页脚距离',
        fields: [
          { key: 'page_number_font', label: '页码字体', type: 'select', options: FONT_OPTIONS },
          { key: 'page_number_size', label: '页码字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36, isFontSize: true },
          { key: 'footer_distance', label: '页脚距底边距离 (cm)', type: 'number', step: 0.1, min: 0, max: 5 },
        ],
      },
      {
        title: '表格样式与对齐',
        fields: [
          { key: 'enable_table_formatting', label: '启用表格自动格式化', type: 'checkbox' },
          { key: 'table_header_bold', label: '表头加粗', type: 'checkbox' },
          { key: 'table_font', label: '表格正文字体', type: 'select', options: FONT_OPTIONS },
          { key: 'table_header_font', label: '表头字体', type: 'select', options: FONT_OPTIONS },
          { key: 'table_size', label: '表格字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36, isFontSize: true },
          { key: 'table_line_spacing', label: '表格行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          { key: 'table_width_percent', label: '表格占页宽比例 (%)', type: 'number', step: 5, min: 50, max: 100 },
          { key: 'table_row_height_cm', label: '最小行高 (cm)', type: 'number', step: 0.1, min: 0, max: 5 },
          { key: 'table_border_size_pt', label: '边框粗细 (磅)', type: 'number', step: 0.25, min: 0, max: 3 },
          { key: 'table_unified_borders', label: '统一表格边框线', type: 'checkbox' },
          { key: 'table_smart_align', label: '单元格智能对齐', type: 'checkbox' },
          { key: 'table_auto_col_width', label: '自动分配列宽', type: 'checkbox' },
        ],
      },
      {
        title: '图表与附件标题',
        fields: [
          { key: 'table_caption_font', label: '表标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'table_caption_size', label: '表标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36, isFontSize: true },
          { key: 'figure_caption_font', label: '图标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'figure_caption_size', label: '图标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36, isFontSize: true },
          { key: 'attachment_font', label: '附件标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'attachment_size', label: '附件标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72, isFontSize: true },
          { key: 'enable_attachment_formatting', label: '启用附件标题格式化', type: 'checkbox' },
        ],
      },
    ],
  },
];

const COMMON_GROUPS = CONFIG_GROUPS.filter((g) => g.tier === 'common');
const ADVANCED_GROUPS = CONFIG_GROUPS.filter((g) => g.tier === 'advanced');
const ALL_NUMERIC_FIELDS: Array<{ field: ConfigField; group: ConfigGroup }> = [];
for (const group of CONFIG_GROUPS) {
  for (const sec of group.sections) {
    for (const field of sec.fields) {
      if (field.type === 'number') {
        ALL_NUMERIC_FIELDS.push({ field, group });
      }
    }
  }
}

function countGroupFields(group: ConfigGroup): number {
  return group.sections.reduce((sum, s) => sum + s.fields.length, 0);
}

function sanitizeTemplateNameLikeBackend(raw: string): string {
  return raw.trim().replace(/[^\w\u4e00-\u9fa5-]+/g, '_');
}

function buildUniqueCopyName(baseName: string, existingNames: Set<string>, suffix = '自定义'): string {
  const firstCandidate = `${baseName}_${suffix}`;
  if (!existingNames.has(firstCandidate)) return firstCandidate;
  let idx = 2;
  while (existingNames.has(`${baseName}_${suffix}${idx}`)) {
    idx += 1;
  }
  return `${baseName}_${suffix}${idx}`;
}

export interface StyleTemplateSettingsPanelProps {
  /** 从其他页面（标书导出 / Word 排版）跳转传入的默认定位模板名称 */
  initialTemplate?: string;
  /** 模板总数变化回调（用于同步平台设置页签计数） */
  onTemplateCountChange?: (count: number) => void;
  /** 未保存状态变化回调（供父页签切换时拦截提示） */
  onDirtyChange?: (dirty: boolean) => void;
}

export default function StyleTemplateSettingsPanel({
  initialTemplate,
  onTemplateCountChange,
  onDirtyChange,
}: StyleTemplateSettingsPanelProps) {
  const { isMobile } = useResponsive();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);
  const canManageTemplates = hasPermission(user, 'format.template', authRequired);
  const [templates, setTemplates] = useState<StyleTemplateItem[]>(FALLBACK_TEMPLATES);
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [configTemplate, setConfigTemplate] = useState<string>(() => {
    const trimmed = initialTemplate?.trim();
    return trimmed || DEFAULT_TEMPLATE_NAME;
  });
  const [configData, setConfigData] = useState<Record<string, unknown>>({});
  const [configOriginal, setConfigOriginal] = useState<Record<string, unknown>>({});
  const [numberDrafts, setNumberDrafts] = useState<Record<string, string>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configMessage, setConfigMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [newTemplateName, setNewTemplateName] = useState('');
  const [showNewTemplate, setShowNewTemplate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showAdvancedSection, setShowAdvancedSection] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    common_body: true,
    common_headings: true,
    common_page: true,
    adv_subheadings: false,
    adv_heading_spacing: false,
    adv_paragraph_indent: false,
    adv_table_footer: false,
  });

  const mountedRef = useRef(true);
  const configLoadSeqRef = useRef(0);
  const newTemplateInputRef = useRef<HTMLInputElement | null>(null);
  const initialTemplateRef = useRef(initialTemplate);
  initialTemplateRef.current = initialTemplate;
  const lastAppliedInitialRef = useRef<string | undefined>(undefined);
  const onTemplateCountChangeRef = useRef(onTemplateCountChange);
  onTemplateCountChangeRef.current = onTemplateCountChange;
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  const loadTemplates = useCallback(async (): Promise<StyleTemplateItem[]> => {
    setTemplatesLoading(true);
    try {
      const res = await formatApi.listTemplates();
      const rawList = Array.isArray(res.data?.templates) ? (res.data.templates as StyleTemplateItem[]) : [];
      const list = rawList.length > 0 ? rawList : FALLBACK_TEMPLATES;
      if (mountedRef.current) {
        setTemplates(list);
        onTemplateCountChangeRef.current?.(list.length);
      }
      return list;
    } catch (e: unknown) {
      if (mountedRef.current) {
        onTemplateCountChangeRef.current?.(FALLBACK_TEMPLATES.length);
        setConfigMessage({
          type: 'error',
          text: getApiErrorMessage(e, '加载自定义模板列表失败，当前仅展示内置模板'),
        });
      }
      return FALLBACK_TEMPLATES;
    } finally {
      if (mountedRef.current) {
        setTemplatesLoading(false);
      }
    }
  }, []);

  const loadTemplateConfig = useCallback(async (name: string) => {
    const seq = ++configLoadSeqRef.current;
    setConfigLoading(true);
    try {
      const res = await formatApi.getTemplate(name);
      if (!mountedRef.current || configLoadSeqRef.current !== seq) return;
      const cfg = (res.data?.config && typeof res.data.config === 'object' ? res.data.config : {}) as Record<
        string,
        unknown
      >;
      setConfigData({ ...cfg });
      setConfigOriginal({ ...cfg });
      setNumberDrafts({});
      setFieldErrors({});
    } catch (e: unknown) {
      if (!mountedRef.current || configLoadSeqRef.current !== seq) return;
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, `加载模板「${name}」参数失败`) });
    } finally {
      if (mountedRef.current && configLoadSeqRef.current === seq) {
        setConfigLoading(false);
      }
    }
  }, []);

  // 首次挂载先加载完整模板列表，再匹配 URL 传入的 initialTemplate（兼容自定义模板，不闪烁默认模板）
  useEffect(() => {
    let active = true;
    const init = async () => {
      const list = await loadTemplates();
      if (!active || !mountedRef.current) return;
      const trimmed = initialTemplateRef.current?.trim();
      if (trimmed) {
        lastAppliedInitialRef.current = trimmed;
        if (list.some((t) => t.name === trimmed)) {
          setConfigTemplate(trimmed);
        } else {
          setConfigTemplate(DEFAULT_TEMPLATE_NAME);
        }
      } else if (!list.some((t) => t.name === DEFAULT_TEMPLATE_NAME) && list[0]) {
        setConfigTemplate(list[0].name);
      }
      setTemplatesLoaded(true);
    };
    void init();
    return () => {
      active = false;
    };
  }, [loadTemplates]);

  // 运行期间若 URL 传入了新的 template 参数，自动定位到该模板
  useEffect(() => {
    if (!templatesLoaded) return;
    const trimmed = initialTemplate?.trim();
    if (!trimmed || lastAppliedInitialRef.current === trimmed) return;
    lastAppliedInitialRef.current = trimmed;
    if (templates.some((t) => t.name === trimmed)) {
      setConfigTemplate(trimmed);
      setConfigMessage(null);
      setShowNewTemplate(false);
      setConfirmDelete(false);
    }
  }, [initialTemplate, templatesLoaded, templates]);

  useEffect(() => {
    if (!templatesLoaded) return;
    void loadTemplateConfig(configTemplate);
  }, [configTemplate, templatesLoaded, loadTemplateConfig]);

  const isBuiltinTemplate = BUILTIN_TEMPLATES.includes(configTemplate);
  const isReadOnlyForm = !canManageTemplates || isBuiltinTemplate;

  const isConfigModified = useMemo(() => {
    const dataChanged = Object.keys(configData).some(
      (k) => JSON.stringify(configData[k]) !== JSON.stringify(configOriginal[k]),
    );
    if (dataChanged) return true;
    return Object.entries(numberDrafts).some(([k, raw]) => {
      const orig = configOriginal[k];
      return raw.trim() !== (orig != null ? String(orig) : '');
    });
  }, [configData, configOriginal, numberDrafts]);

  useEffect(() => {
    onDirtyChangeRef.current?.(canManageTemplates && !isBuiltinTemplate && isConfigModified);
  }, [canManageTemplates, isBuiltinTemplate, isConfigModified]);

  const activeTemplateInfo = templates.find((t) => t.name === configTemplate);

  const openCreateFromCurrent = () => {
    const existingNames = new Set(templates.map((t) => t.name));
    setNewTemplateName(buildUniqueCopyName(configTemplate, existingNames, '定制版'));
    setShowNewTemplate(true);
    setConfirmDelete(false);
    setConfigMessage(null);
    requestAnimationFrame(() => {
      newTemplateInputRef.current?.focus();
      newTemplateInputRef.current?.select();
    });
  };

  const handleSelectTemplate = (nextName: string) => {
    if (nextName === configTemplate) return;
    if (canManageTemplates && !isBuiltinTemplate && isConfigModified) {
      const ok = window.confirm('当前自定义模板有尚未保存的修改，切换模板将丢失未保存更改，确定继续吗？');
      if (!ok) return;
    }
    setConfigTemplate(nextName);
    setConfigMessage(null);
    setConfirmDelete(false);
  };

  const handleRefresh = async () => {
    if (canManageTemplates && !isBuiltinTemplate && isConfigModified) {
      const ok = window.confirm('当前自定义模板有尚未保存的修改，刷新将丢弃未保存更改，确定继续吗？');
      if (!ok) return;
    }
    setConfigMessage(null);
    const list = await loadTemplates();
    if (!mountedRef.current) return;
    const targetName = list.some((t) => t.name === configTemplate) ? configTemplate : DEFAULT_TEMPLATE_NAME;
    if (targetName !== configTemplate) {
      setConfigTemplate(targetName);
    } else {
      await loadTemplateConfig(targetName);
    }
  };

  const handleConfigChange = (key: string, value: unknown) => {
    if (isReadOnlyForm) return;
    setConfigData((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  };

  const validateNumericField = (field: ConfigField, rawValue: string): { ok: true; num: number } | { ok: false; error: string } => {
    const trimmed = rawValue.trim();
    if (!trimmed) {
      return { ok: false, error: `「${field.label}」不能为空` };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { ok: false, error: `「${field.label}」须为有效数字` };
    }
    if (field.min !== undefined && num < field.min) {
      return { ok: false, error: `「${field.label}」不能小于 ${field.min}` };
    }
    if (field.max !== undefined && num > field.max) {
      return { ok: false, error: `「${field.label}」不能大于 ${field.max}` };
    }
    return { ok: true, num };
  };

  const validateAndBuildSavePayload = (): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } => {
    const payload: Record<string, unknown> = { ...configData };
    const nextErrors: Record<string, string> = {};
    let firstError = '';
    let firstErrorGroup: ConfigGroup | null = null;

    for (const { field, group } of ALL_NUMERIC_FIELDS) {
      const hasDraft = field.key in numberDrafts;
      const rawVal = hasDraft
        ? numberDrafts[field.key]
        : payload[field.key] != null
          ? String(payload[field.key])
          : '';
      // 若后端模板本身未提供该字段且用户未输入，跳过强制校验以免阻断保存
      if (!hasDraft && (payload[field.key] === undefined || payload[field.key] === null)) {
        continue;
      }
      const checked = validateNumericField(field, rawVal);
      if (!checked.ok) {
        nextErrors[field.key] = checked.error;
        if (!firstError) {
          firstError = checked.error;
          firstErrorGroup = group;
        }
      } else {
        payload[field.key] = checked.num;
      }
    }

    setFieldErrors(nextErrors);
    if (firstError) {
      if (firstErrorGroup) {
        if (firstErrorGroup.tier === 'advanced') {
          setShowAdvancedSection(true);
        }
        setExpandedGroups((prev) => ({ ...prev, [firstErrorGroup!.key]: true }));
      }
      return { ok: false, error: firstError };
    }
    return { ok: true, payload };
  };

  const handleSaveConfig = async () => {
    if (!canManageTemplates) return;
    if (isBuiltinTemplate) {
      setConfigMessage({
        type: 'error',
        text: '内置标准模板不可直接覆盖，请点击「基于此模板创建自定义模板」另存为自定义名称',
      });
      return;
    }
    const validated = validateAndBuildSavePayload();
    if (!validated.ok) {
      setConfigMessage({ type: 'error', text: validated.error });
      return;
    }

    setConfigSaving(true);
    setConfigMessage(null);
    try {
      await formatApi.saveTemplate(configTemplate, validated.payload);
      if (!mountedRef.current) return;
      setConfigData({ ...validated.payload });
      setConfigOriginal({ ...validated.payload });
      setNumberDrafts({});
      setFieldErrors({});
      setConfigMessage({
        type: 'success',
        text: `模板「${configTemplate}」保存成功，标书导出与 Word 排版将同步应用最新参数`,
      });
      await loadTemplates();
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '保存模板失败') });
    } finally {
      if (mountedRef.current) {
        setConfigSaving(false);
      }
    }
  };

  const handleResetConfig = () => {
    setConfigData({ ...configOriginal });
    setNumberDrafts({});
    setFieldErrors({});
    setConfigMessage(null);
  };

  const handleCreateTemplate = async () => {
    if (!canManageTemplates) return;
    const trimmedName = newTemplateName.trim();
    if (!trimmedName) return;
    const sanitizedName = sanitizeTemplateNameLikeBackend(trimmedName);
    if (!sanitizedName || sanitizedName.startsWith('.')) {
      setConfigMessage({
        type: 'error',
        text: '模板名称仅支持中文、字母、数字、下划线(_)与连字符(-)，请重新输入',
      });
      return;
    }
    if (BUILTIN_TEMPLATES.includes(trimmedName) || BUILTIN_TEMPLATES.includes(sanitizedName)) {
      setConfigMessage({
        type: 'error',
        text: `「${trimmedName}」与内置标准模板重名，请更换其他自定义名称`,
      });
      return;
    }
    const existingConflict = templates.find(
      (t) => t.name === trimmedName || t.name === sanitizedName,
    );
    if (existingConflict) {
      setConfigMessage({
        type: 'error',
        text: `已存在名为「${existingConflict.name}」的自定义模板，请更换其他名称以免覆盖原有配置`,
      });
      return;
    }

    const validated = validateAndBuildSavePayload();
    if (!validated.ok) {
      setConfigMessage({ type: 'error', text: validated.error });
      return;
    }

    setConfigSaving(true);
    setConfigMessage(null);
    try {
      const res = await formatApi.saveTemplate(trimmedName, validated.payload);
      if (!mountedRef.current) return;
      const savedName =
        typeof res.data?.name === 'string' && res.data.name.trim()
          ? res.data.name.trim()
          : sanitizedName;
      setShowNewTemplate(false);
      setNewTemplateName('');
      setConfirmDelete(false);
      setNumberDrafts({});
      setFieldErrors({});
      setConfigData({ ...validated.payload });
      setConfigOriginal({ ...validated.payload });
      setConfigTemplate(savedName);
      setConfigMessage({
        type: 'success',
        text:
          savedName !== trimmedName
            ? `模板已创建为「${savedName}」（系统已自动清理特殊符号），现在可自由修改并保存参数`
            : `模板「${savedName}」创建成功，现在可自由修改并保存参数`,
      });
      await loadTemplates();
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '创建模板失败') });
    } finally {
      if (mountedRef.current) {
        setConfigSaving(false);
      }
    }
  };

  const handleDuplicateTemplate = async () => {
    if (!canManageTemplates) return;
    const validated = validateAndBuildSavePayload();
    if (!validated.ok) {
      setConfigMessage({ type: 'error', text: validated.error });
      return;
    }
    const existingNames = new Set(templates.map((t) => t.name));
    const newName = buildUniqueCopyName(configTemplate, existingNames, '副本');
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      const res = await formatApi.saveTemplate(newName, validated.payload);
      if (!mountedRef.current) return;
      const savedName =
        typeof res.data?.name === 'string' && res.data.name.trim() ? res.data.name.trim() : newName;
      setConfirmDelete(false);
      setNumberDrafts({});
      setFieldErrors({});
      setConfigTemplate(savedName);
      setConfigMessage({ type: 'success', text: `已复制为自定义模板「${savedName}」，可直接编辑并保存` });
      await loadTemplates();
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '复制模板失败') });
    } finally {
      if (mountedRef.current) {
        setConfigSaving(false);
      }
    }
  };

  const handleDeleteTemplate = async () => {
    if (!canManageTemplates) return;
    if (BUILTIN_TEMPLATES.includes(configTemplate)) {
      setConfigMessage({ type: 'error', text: '内置模板不可删除' });
      return;
    }
    const deletedName = configTemplate;
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      const res = await formatApi.deleteTemplate(deletedName);
      if (!mountedRef.current) return;
      if (res.data?.success === false) {
        setConfigMessage({ type: 'error', text: res.data.error || '删除失败' });
      } else {
        setConfirmDelete(false);
        setNumberDrafts({});
        setFieldErrors({});
        setConfigTemplate(DEFAULT_TEMPLATE_NAME);
        setConfigMessage({ type: 'success', text: `自定义模板「${deletedName}」已删除` });
        await loadTemplates();
      }
    } catch (e: unknown) {
      if (!mountedRef.current) return;
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '删除模板失败') });
    } finally {
      if (mountedRef.current) {
        setConfigSaving(false);
      }
    }
  };

  const toggleGroup = (key: string) => {
    setExpandedGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderConfigField = (field: ConfigField) => {
    const value = configData[field.key];
    const errorMsg = fieldErrors[field.key];

    if (field.type === 'checkbox') {
      return (
        <div key={field.key} style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              minHeight: 'var(--control-height)',
              padding: '6px 12px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--color-border)',
              background: value ? '#f8fbff' : 'var(--color-surface-subtle)',
              cursor: isReadOnlyForm ? 'not-allowed' : 'pointer',
              transition: 'background-color var(--transition-fast), border-color var(--transition-fast)',
            }}
          >
            <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-body)' }}>
              {field.label}
            </span>
            <input
              type="checkbox"
              checked={!!value}
              onChange={(e) => handleConfigChange(field.key, e.target.checked)}
              style={{
                width: '16px',
                height: '16px',
                cursor: isReadOnlyForm ? 'not-allowed' : 'pointer',
                accentColor: 'var(--color-primary)',
                flexShrink: 0,
              }}
            />
          </label>
        </div>
      );
    }

    if (field.type === 'select') {
      const strVal = String(value || '');
      const baseOptions = field.options || [];
      const selectOptions =
        strVal && !baseOptions.includes(strVal) ? [strVal, ...baseOptions] : baseOptions;
      return (
        <div key={field.key}>
          <label className="bm-label">{field.label}</label>
          <select
            value={strVal}
            onChange={(e) => handleConfigChange(field.key, e.target.value)}
            className="bm-select"
          >
            {selectOptions.map((opt) => (
              <option key={opt} value={opt}>
                {field.optionLabels?.[opt] || opt}
              </option>
            ))}
          </select>
        </div>
      );
    }

    if (field.type === 'number') {
      const draftStr = field.key in numberDrafts ? numberDrafts[field.key] : value != null ? String(value) : '';
      const numericVal = Number(draftStr);
      const matchedPreset =
        field.isFontSize && draftStr.trim() !== '' && Number.isFinite(numericVal)
          ? CHINESE_FONT_SIZE_PRESETS.find((p) => Math.abs(p.pt - numericVal) < 0.01)
          : undefined;

      return (
        <div key={field.key}>
          <label className="bm-label">{field.label}</label>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            {field.isFontSize && (
              <select
                aria-label={`${field.label} 常用中文字号`}
                value={matchedPreset ? String(matchedPreset.pt) : 'custom'}
                onChange={(e) => {
                  if (e.target.value === 'custom') return;
                  const chosen = parseFloat(e.target.value);
                  if (Number.isFinite(chosen)) {
                    setNumberDrafts((prev) => {
                      if (!(field.key in prev)) return prev;
                      const copy = { ...prev };
                      delete copy[field.key];
                      return copy;
                    });
                    handleConfigChange(field.key, chosen);
                  }
                }}
                className="bm-select"
                style={{ flex: '1.15 1 0', minWidth: 0 }}
              >
                {CHINESE_FONT_SIZE_PRESETS.filter(
                  (p) =>
                    (field.min === undefined || p.pt >= field.min) &&
                    (field.max === undefined || p.pt <= field.max),
                ).map((p) => (
                  <option key={p.pt} value={String(p.pt)}>
                    {p.label}
                  </option>
                ))}
                <option value="custom">自定义磅值</option>
              </select>
            )}
            <input
              type="number"
              value={draftStr}
              step={field.step || 1}
              min={field.min}
              max={field.max}
              aria-label={field.label}
              onChange={(e) => {
                if (isReadOnlyForm) return;
                const raw = e.target.value;
                setNumberDrafts((prev) => ({ ...prev, [field.key]: raw }));
                if (raw.trim() !== '') {
                  const parsed = Number(raw);
                  if (Number.isFinite(parsed)) {
                    setConfigData((prev) => ({ ...prev, [field.key]: parsed }));
                  }
                }
                setFieldErrors((prev) => {
                  if (!(field.key in prev)) return prev;
                  const copy = { ...prev };
                  delete copy[field.key];
                  return copy;
                });
              }}
              onBlur={() => {
                if (isReadOnlyForm) return;
                const currentRaw =
                  field.key in numberDrafts ? numberDrafts[field.key] : value != null ? String(value) : '';
                const checked = validateNumericField(field, currentRaw);
                if (!checked.ok) {
                  setFieldErrors((prev) => ({ ...prev, [field.key]: checked.error }));
                } else {
                  setConfigData((prev) => ({ ...prev, [field.key]: checked.num }));
                  setNumberDrafts((prev) => {
                    if (!(field.key in prev)) return prev;
                    const copy = { ...prev };
                    delete copy[field.key];
                    return copy;
                  });
                }
              }}
              className="bm-input"
              style={{
                flex: field.isFontSize ? '0.85 1 0' : 1,
                minWidth: field.isFontSize ? '76px' : 0,
                borderColor: errorMsg ? 'var(--color-danger)' : undefined,
              }}
            />
          </div>
          {errorMsg ? (
            <div style={{ fontSize: '11.5px', color: 'var(--color-danger)', marginTop: '4px' }}>
              {errorMsg}
            </div>
          ) : field.hint ? (
            <div style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', marginTop: '4px', lineHeight: 1.4 }}>
              {field.hint}
            </div>
          ) : null}
        </div>
      );
    }

    return (
      <div key={field.key}>
        <label className="bm-label">{field.label}</label>
        <input
          type="text"
          value={String(value || '')}
          onChange={(e) => handleConfigChange(field.key, e.target.value)}
          className="bm-input"
        />
      </div>
    );
  };

  const renderGroupCard = (group: ConfigGroup) => {
    const isOpen = !!expandedGroups[group.key];
    return (
      <div
        key={group.key}
        id={`settings-template-group-${group.key}`}
        style={{
          border: '1px solid var(--color-border)',
          borderRadius: '10px',
          overflow: 'hidden',
          background: 'var(--color-surface)',
        }}
      >
        <button
          type="button"
          onClick={() => toggleGroup(group.key)}
          style={{
            width: '100%',
            padding: isMobile ? '10px 12px' : '11px 16px',
            background: 'var(--color-surface-subtle)',
            border: 'none',
            borderBottom: isOpen ? '1px solid var(--color-border)' : 'none',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            textAlign: 'left',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
            {isOpen ? (
              <ChevronDown size={15} color="var(--color-text-secondary)" />
            ) : (
              <ChevronRight size={15} color="var(--color-text-secondary)" />
            )}
            <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
              {group.label}
            </span>
            <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              {group.description}
            </span>
          </div>
          <span className="bm-badge bm-badge-neutral" style={{ flexShrink: 0 }}>
            {countGroupFields(group)} 项
          </span>
        </button>

        {isOpen && (
          <fieldset
            disabled={isReadOnlyForm || configLoading}
            style={{
              border: 'none',
              margin: 0,
              padding: isMobile ? '12px' : '16px 18px',
              display: 'flex',
              flexDirection: 'column',
              gap: '18px',
              opacity: isReadOnlyForm ? 0.78 : 1,
            }}
          >
            {group.sections.map((section, sIdx) => (
              <div key={sIdx}>
                {section.title && (
                  <div
                    style={{
                      fontSize: '12.5px',
                      fontWeight: 600,
                      color: 'var(--color-text-secondary)',
                      marginBottom: '12px',
                      paddingBottom: '6px',
                      borderBottom: '1px dashed var(--color-border)',
                    }}
                  >
                    {section.title}
                  </div>
                )}
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: isMobile
                      ? 'minmax(0, 1fr)'
                      : 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
                    gap: '12px 18px',
                  }}
                >
                  {section.fields.map((field) => renderConfigField(field))}
                </div>
              </div>
            ))}
          </fieldset>
        )}
      </div>
    );
  };

  const advancedFieldTotal = ADVANCED_GROUPS.reduce((sum, g) => sum + countGroupFields(g), 0);

  return (
    <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* 顶部标题与保存操作栏 */}
      <div className="bm-card-header" style={{ marginBottom: 0, alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 240px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <BookOpen size={16} color="var(--color-primary)" />
              <span>{canManageTemplates ? '排版样式模板管理' : '排版样式模板预览'}</span>
            </h3>
            <span className="bm-tab-count">{templates.length}</span>
            {canManageTemplates && !isBuiltinTemplate && isConfigModified && (
              <span className="bm-badge bm-badge-warning">有未保存修改</span>
            )}
          </div>
          <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
            {canManageTemplates
              ? '全站共用排版样式中心，支持常用中文字号快捷选择，保存后同步应用于「标书导出」与「Word 排版」。'
              : '全站共用排版样式中心，您可浏览所有内置及企业样式模板的参数规范并在导出与排版时直接选用。'}
          </p>
        </div>

        <div className="bm-filter-bar">
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={templatesLoading || configLoading || configSaving}
            className="bm-btn bm-btn-secondary bm-btn-sm"
            title="刷新模板列表与参数"
          >
            <RefreshCw size={13} />
            <span>刷新</span>
          </button>
          {canManageTemplates && !isBuiltinTemplate && (
            <>
              <button
                type="button"
                onClick={handleResetConfig}
                disabled={!isConfigModified || configSaving}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RotateCcw size={13} />
                <span>重置修改</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSaveConfig()}
                disabled={configSaving || configLoading || !isConfigModified}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Save size={13} />
                <span>{configSaving ? '保存中...' : '保存配置'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* 模板选择与增删复制工具条 */}
      <div
        style={{
          padding: '12px 14px',
          borderRadius: '10px',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface-subtle)',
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
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              width: isMobile ? '100%' : undefined,
            }}
          >
            <label
              htmlFor="style-template-select"
              style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text)' }}
            >
              当前模板：
            </label>
            <select
              id="style-template-select"
              aria-label="当前编辑模板"
              value={configTemplate}
              onChange={(e) => handleSelectTemplate(e.target.value)}
              className="bm-select bm-select-sm"
              style={{
                width: isMobile ? '100%' : 'auto',
                minWidth: isMobile ? 0 : '210px',
                maxWidth: '100%',
                background: 'var(--color-surface)',
              }}
            >
              {templates.map((t) => (
                <option key={t.name} value={t.name}>
                  {BUILTIN_TEMPLATES.includes(t.name) ? `${t.name}（内置）` : `${t.name}（自定义）`}
                </option>
              ))}
            </select>
            <span className={`bm-badge ${!canManageTemplates || isBuiltinTemplate ? 'bm-badge-neutral' : 'bm-badge-primary'}`}>
              {!canManageTemplates ? '只读预览' : isBuiltinTemplate ? '内置只读' : '自定义可编辑'}
            </span>
          </div>

          {canManageTemplates && (
            <div className="bm-filter-bar">
              <button
                type="button"
                onClick={() => {
                  if (showNewTemplate) {
                    setShowNewTemplate(false);
                  } else {
                    openCreateFromCurrent();
                  }
                }}
                disabled={configSaving}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <Plus size={13} />
                <span>新建模板</span>
              </button>
              <button
                type="button"
                onClick={() => void handleDuplicateTemplate()}
                disabled={configSaving || configLoading}
                className="bm-btn bm-btn-soft bm-btn-sm"
              >
                <Copy size={13} />
                <span>一键复制副本</span>
              </button>
              {!isBuiltinTemplate && !confirmDelete && (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={configSaving}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                  style={{ color: 'var(--color-danger)' }}
                >
                  <Trash2 size={13} />
                  <span>删除</span>
                </button>
              )}
              {!isBuiltinTemplate && confirmDelete && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <button
                    type="button"
                    onClick={() => void handleDeleteTemplate()}
                    disabled={configSaving}
                    className="bm-btn bm-btn-danger bm-btn-sm"
                  >
                    <Trash2 size={13} />
                    <span>确认删除</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    disabled={configSaving}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    取消
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div
          style={{
            fontSize: '12px',
            color: 'var(--color-text-secondary)',
          }}
        >
          {activeTemplateInfo?.description
            ? `模板说明：${activeTemplateInfo.description}`
            : '自定义排版样式模板，支持常用版式速调与精细排版参数定制。'}
        </div>
      </div>

      {/* 内置模板只读提示条 + 醒目「基于此模板创建自定义模板」主操作按钮 */}
      {!canManageTemplates ? (
        <div className="bm-callout bm-callout-info" style={{ padding: '9px 12px' }}>
          <Info size={14} style={{ flexShrink: 0 }} />
          <span>
            企业共享样式模板（只读）：您可查看全部版式参数，并在「标书导出」和「Word 排版」中直接选用；如需新增或调整自定义模板请联系管理员。
          </span>
        </div>
      ) : isBuiltinTemplate ? (
        <div
          className="bm-callout bm-callout-warning"
          style={{
            padding: '10px 14px',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 280px' }}>
            <Info size={15} style={{ flexShrink: 0 }} />
            <span>
              「{configTemplate}」为内置标准模板，不支持直接修改原模板参数。您可以一键基于它创建专属自定义模板再自由调整。
            </span>
          </div>
          <button
            type="button"
            onClick={openCreateFromCurrent}
            disabled={configSaving || configLoading}
            className="bm-btn bm-btn-primary bm-btn-sm"
            style={{ flexShrink: 0 }}
          >
            <Plus size={13} />
            <span>基于此模板创建自定义模板</span>
          </button>
        </div>
      ) : null}

      {canManageTemplates && showNewTemplate && (
        <div
          style={{
            padding: '12px 14px',
            border: '1px solid var(--color-primary-border)',
            borderRadius: '10px',
            background: 'var(--color-primary-light)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              width: isMobile ? '100%' : undefined,
            }}
          >
            <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text)' }}>新模板名称：</span>
            <input
              ref={newTemplateInputRef}
              type="text"
              value={newTemplateName}
              onChange={(e) => setNewTemplateName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && newTemplateName.trim() && !configSaving) {
                  void handleCreateTemplate();
                } else if (e.key === 'Escape') {
                  setShowNewTemplate(false);
                  setNewTemplateName('');
                }
              }}
              placeholder="如：集团商务标标准版"
              className="bm-input bm-input-sm"
              style={{ background: 'var(--color-surface)', width: isMobile ? '100%' : '240px', maxWidth: '100%' }}
            />
            <button
              type="button"
              onClick={() => void handleCreateTemplate()}
              disabled={!newTemplateName.trim() || configSaving}
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              创建模板
            </button>
            <button
              type="button"
              onClick={() => {
                setShowNewTemplate(false);
                setNewTemplateName('');
              }}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              取消
            </button>
          </div>
          <span style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)' }}>
            将复制「{configTemplate}」的全部参数作为初始底稿
          </span>
        </div>
      )}

      {configMessage && (
        <div
          className={`bm-callout ${configMessage.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
        >
          {configMessage.type === 'success' ? (
            <CheckCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          ) : (
            <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
          )}
          <span>{configMessage.text}</span>
        </div>
      )}

      {configLoading && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
          <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
          <span>正在加载模板「{configTemplate}」的参数配置...</span>
        </div>
      )}

      {/* 常用版式速调（默认展开） */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {COMMON_GROUPS.map((group) => renderGroupCard(group))}
      </div>

      {/* 默认折叠：更多精细排版参数（四至八级标题、段间距、表格边框与图表附件） */}
      <div
        style={{
          border: '1px solid var(--color-border)',
          borderRadius: '10px',
          background: 'var(--color-surface-subtle)',
          overflow: 'hidden',
        }}
      >
        <button
          type="button"
          onClick={() => setShowAdvancedSection((prev) => !prev)}
          style={{
            width: '100%',
            padding: isMobile ? '11px 12px' : '12px 16px',
            border: 'none',
            borderBottom: showAdvancedSection ? '1px solid var(--color-border)' : 'none',
            background: 'var(--color-surface-subtle)',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            textAlign: 'left',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
            {showAdvancedSection ? (
              <ChevronDown size={15} color="var(--color-text-secondary)" />
            ) : (
              <ChevronRight size={15} color="var(--color-text-secondary)" />
            )}
            <SlidersHorizontal size={14} color="var(--color-primary)" />
            <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
              更多精细排版参数（四至八级标题、段间距、表格与图表附件）
            </span>
            <span className="bm-badge bm-badge-neutral">{advancedFieldTotal} 项</span>
          </div>
          <span style={{ fontSize: '12px', color: 'var(--color-text-muted)', flexShrink: 0 }}>
            {showAdvancedSection ? '收起' : '展开'}
          </span>
        </button>

        {showAdvancedSection && (
          <div
            style={{
              padding: isMobile ? '10px' : '14px',
              background: 'var(--color-surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            {ADVANCED_GROUPS.map((group) => renderGroupCard(group))}
          </div>
        )}
      </div>
    </section>
  );
}
