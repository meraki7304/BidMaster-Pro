import { useState, useEffect, useCallback, useRef } from 'react';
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
} from 'lucide-react';
import { formatApi, getApiErrorMessage } from '../../services/api';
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
}

interface ConfigSubSection {
  title?: string;
  fields: ConfigField[];
}

interface ConfigGroup {
  key: string;
  label: string;
  description: string;
  sections: ConfigSubSection[];
}

const FONT_OPTIONS = [
  '方正小标宋简体', '黑体', '宋体', '仿宋', '楷体', '仿宋_GB2312', '楷体_GB2312',
  '华文中宋', '华文楷体', '华文仿宋', '微软雅黑', '等线',
  'Times New Roman', 'Arial', 'Calibri', 'Cambria',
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
  {
    key: 'page_margins',
    label: '页面边距',
    description: '纸张规格与上下左右页边距参数',
    sections: [
      {
        fields: [
          { key: 'margin_top', label: '上边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'margin_bottom', label: '下边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'margin_left', label: '左边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'margin_right', label: '右边距 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'force_a4', label: '强制 A4 纸张规格', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'headings',
    label: '各级标题样式',
    description: '文件标题、副题、一至八级标题字体字号、加粗、段间距与大纲编号',
    sections: [
      {
        title: '文件标题、副题与大纲编号',
        fields: [
          { key: 'title_font', label: '文件标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'title_size', label: '文件标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'title_line_spacing', label: '标题行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          {
            key: 'heading_number_format',
            label: '标题编号格式',
            type: 'select',
            options: HEADING_NUMBER_FORMAT_OPTIONS,
            optionLabels: HEADING_NUMBER_FORMAT_LABELS,
          },
          { key: 'subtitle_font', label: '副题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'subtitle_size', label: '副题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'subtitle_line_spacing', label: '副题行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          { key: 'set_outline', label: '自动设置文档大纲级别', type: 'checkbox' },
        ],
      },
      {
        title: '一至八级标题字体与字号',
        fields: [
          { key: 'h1_font', label: '一级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h1_size', label: '一级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h2_font', label: '二级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h2_size', label: '二级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h3_font', label: '三级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h3_size', label: '三级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h4_font', label: '四级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h4_size', label: '四级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h5_font', label: '五级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h5_size', label: '五级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h6_font', label: '六级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h6_size', label: '六级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h7_font', label: '七级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h7_size', label: '七级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'h8_font', label: '八级标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'h8_size', label: '八级标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
        ],
      },
      {
        title: '标题段前 / 段后间距',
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
      {
        title: '各级标题加粗控制',
        fields: [
          { key: 'h1_bold', label: '一级标题加粗', type: 'checkbox' },
          { key: 'h2_bold', label: '二级标题加粗', type: 'checkbox' },
          { key: 'h3_bold', label: '三级标题加粗', type: 'checkbox' },
          { key: 'h4_bold', label: '四级标题加粗', type: 'checkbox' },
          { key: 'h5_bold', label: '五级标题加粗', type: 'checkbox' },
          { key: 'h6_bold', label: '六级标题加粗', type: 'checkbox' },
          { key: 'h7_bold', label: '七级标题加粗', type: 'checkbox' },
          { key: 'h8_bold', label: '八级标题加粗', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'body_paragraph',
    label: '正文与段落',
    description: '中英文字体字号、行距、缩进与标点排版规则',
    sections: [
      {
        fields: [
          { key: 'body_font', label: '正文字体', type: 'select', options: FONT_OPTIONS },
          { key: 'body_size', label: '正文字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36 },
          { key: 'line_spacing', label: '行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          { key: 'line_spacing_mode', label: '行距模式', type: 'select', options: LINE_SPACING_MODE_OPTIONS },
          { key: 'left_indent_cm', label: '左缩进 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'right_indent_cm', label: '右缩进 (cm)', type: 'number', step: 0.1, min: 0, max: 10 },
          { key: 'english_font', label: '英文字体', type: 'select', options: FONT_OPTIONS },
          { key: 'use_custom_english_font', label: '启用自定义英文字体', type: 'checkbox' },
          { key: 'indent_h4', label: '四级标题缩进量', type: 'number', step: 10, min: 0, max: 2000 },
          { key: 'indent_h5', label: '五级标题缩进量', type: 'number', step: 10, min: 0, max: 2000 },
          { key: 'normalize_punctuation', label: '标点符号规范化', type: 'checkbox' },
          { key: 'bold_before_colon', label: '冒号前加粗', type: 'checkbox' },
        ],
      },
    ],
  },
  {
    key: 'header_footer_table',
    label: '页眉页脚与表格',
    description: '页码样式、页脚距离、表格对齐边框与图表附件标题',
    sections: [
      {
        title: '页码与页脚设置',
        fields: [
          { key: 'page_number_align', label: '页码对齐方式', type: 'select', options: ALIGN_OPTIONS },
          { key: 'page_number_font', label: '页码字体', type: 'select', options: FONT_OPTIONS },
          { key: 'page_number_size', label: '页码字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36 },
          { key: 'footer_distance', label: '页脚距离 (cm)', type: 'number', step: 0.1, min: 0, max: 5 },
          { key: 'strip_metadata', label: '暗标脱敏（清空页眉与文档作者属性）', type: 'checkbox' },
        ],
      },
      {
        title: '表格样式与对齐',
        fields: [
          { key: 'enable_table_formatting', label: '启用表格格式化', type: 'checkbox' },
          { key: 'table_header_bold', label: '表头加粗', type: 'checkbox' },
          { key: 'table_font', label: '表格字体', type: 'select', options: FONT_OPTIONS },
          { key: 'table_header_font', label: '表头字体', type: 'select', options: FONT_OPTIONS },
          { key: 'table_size', label: '表格字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36 },
          { key: 'table_line_spacing', label: '表格行距 (磅)', type: 'number', step: 1, min: 10, max: 72 },
          { key: 'table_width_percent', label: '表格宽度 (%)', type: 'number', step: 5, min: 50, max: 100 },
          { key: 'table_row_height_cm', label: '行高 (cm)', type: 'number', step: 0.1, min: 0, max: 5 },
          { key: 'table_border_size_pt', label: '边框粗细 (磅)', type: 'number', step: 0.25, min: 0, max: 3 },
          { key: 'table_unified_borders', label: '统一表格边框', type: 'checkbox' },
          { key: 'table_smart_align', label: '单元格智能对齐', type: 'checkbox' },
          { key: 'table_auto_col_width', label: '自动分配列宽', type: 'checkbox' },
        ],
      },
      {
        title: '图表与附件标题',
        fields: [
          { key: 'table_caption_font', label: '表标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'table_caption_size', label: '表标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36 },
          { key: 'figure_caption_font', label: '图标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'figure_caption_size', label: '图标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 36 },
          { key: 'attachment_font', label: '附件标题字体', type: 'select', options: FONT_OPTIONS },
          { key: 'attachment_size', label: '附件标题字号 (磅)', type: 'number', step: 0.5, min: 5, max: 72 },
          { key: 'enable_attachment_formatting', label: '启用附件格式化', type: 'checkbox' },
        ],
      },
    ],
  },
];

function countGroupFields(group: ConfigGroup): number {
  return group.sections.reduce((sum, s) => sum + s.fields.length, 0);
}

function buildUniqueCopyName(baseName: string, existingNames: Set<string>): string {
  const firstCandidate = `${baseName}_副本`;
  if (!existingNames.has(firstCandidate)) return firstCandidate;
  let idx = 2;
  while (existingNames.has(`${baseName}_副本${idx}`)) {
    idx += 1;
  }
  return `${baseName}_副本${idx}`;
}

export interface StyleTemplateSettingsPanelProps {
  /** 从其他页面（标书导出 / Word 排版）跳转传入的默认定位模板名称 */
  initialTemplate?: string;
  /** 模板总数变化回调（用于同步平台设置页签计数） */
  onTemplateCountChange?: (count: number) => void;
}

export default function StyleTemplateSettingsPanel({
  initialTemplate,
  onTemplateCountChange,
}: StyleTemplateSettingsPanelProps) {
  const { isMobile } = useResponsive();
  const [templates, setTemplates] = useState<StyleTemplateItem[]>(FALLBACK_TEMPLATES);
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [configTemplate, setConfigTemplate] = useState<string>(() => {
    const trimmed = initialTemplate?.trim();
    return trimmed && BUILTIN_TEMPLATES.includes(trimmed) ? trimmed : DEFAULT_TEMPLATE_NAME;
  });
  const [configData, setConfigData] = useState<Record<string, unknown>>({});
  const [configOriginal, setConfigOriginal] = useState<Record<string, unknown>>({});
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configMessage, setConfigMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [newTemplateName, setNewTemplateName] = useState('');
  const [showNewTemplate, setShowNewTemplate] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    page_margins: true,
    headings: false,
    body_paragraph: false,
    header_footer_table: false,
  });

  const mountedRef = useRef(true);
  const configLoadSeqRef = useRef(0);
  const initialTemplateRef = useRef(initialTemplate);
  initialTemplateRef.current = initialTemplate;
  const lastAppliedInitialRef = useRef<string | undefined>(undefined);
  const onTemplateCountChangeRef = useRef(onTemplateCountChange);
  onTemplateCountChangeRef.current = onTemplateCountChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
    } catch (e) {
      console.error('加载样式模板列表失败', e);
      if (mountedRef.current) {
        onTemplateCountChangeRef.current?.(FALLBACK_TEMPLATES.length);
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
    } catch (e: unknown) {
      if (!mountedRef.current || configLoadSeqRef.current !== seq) return;
      console.error('加载模板配置失败', e);
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, `加载模板「${name}」参数失败`) });
    } finally {
      if (mountedRef.current && configLoadSeqRef.current === seq) {
        setConfigLoading(false);
      }
    }
  }, []);

  // 首次挂载先加载完整模板列表，再匹配 URL 传入的 initialTemplate（兼容自定义模板）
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
        }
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

  const isConfigModified = Object.keys(configData).some(
    (k) => JSON.stringify(configData[k]) !== JSON.stringify(configOriginal[k]),
  );

  const activeTemplateInfo = templates.find((t) => t.name === configTemplate);
  const allGroupsExpanded = CONFIG_GROUPS.every((g) => Boolean(expandedGroups[g.key]));

  const handleSelectTemplate = (nextName: string) => {
    setConfigTemplate(nextName);
    setConfigMessage(null);
    setConfirmDelete(false);
  };

  const handleRefresh = async () => {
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
    setConfigData((prev) => ({ ...prev, [key]: value }));
  };

  const handleSaveConfig = async () => {
    if (isBuiltinTemplate) {
      setConfigMessage({
        type: 'error',
        text: '内置标准模板不可直接覆盖，请点击「复制为自定义模板」或「新建模板」另存为自定义名称',
      });
      return;
    }
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      await formatApi.saveTemplate(configTemplate, configData);
      if (!mountedRef.current) return;
      setConfigOriginal({ ...configData });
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
    setConfigMessage(null);
  };

  const handleCreateTemplate = async () => {
    const trimmedName = newTemplateName.trim();
    if (!trimmedName) return;
    if (BUILTIN_TEMPLATES.includes(trimmedName)) {
      setConfigMessage({
        type: 'error',
        text: `「${trimmedName}」为内置标准模板名称，请更换其他自定义名称`,
      });
      return;
    }
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      await formatApi.saveTemplate(trimmedName, configData);
      if (!mountedRef.current) return;
      setShowNewTemplate(false);
      setNewTemplateName('');
      setConfirmDelete(false);
      setConfigTemplate(trimmedName);
      setConfigMessage({ type: 'success', text: `模板「${trimmedName}」创建成功，现在可自由修改并保存参数` });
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
    const existingNames = new Set(templates.map((t) => t.name));
    const newName = buildUniqueCopyName(configTemplate, existingNames);
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      await formatApi.saveTemplate(newName, configData);
      if (!mountedRef.current) return;
      setConfirmDelete(false);
      setConfigTemplate(newName);
      setConfigMessage({ type: 'success', text: `已复制为自定义模板「${newName}」，可直接编辑并保存` });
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

  const handleToggleAllGroups = () => {
    const nextOpen = !allGroupsExpanded;
    const nextState: Record<string, boolean> = {};
    for (const g of CONFIG_GROUPS) {
      nextState[g.key] = nextOpen;
    }
    setExpandedGroups(nextState);
  };

  const renderConfigField = (field: ConfigField) => {
    const value = configData[field.key];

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
              cursor: isBuiltinTemplate ? 'not-allowed' : 'pointer',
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
                cursor: isBuiltinTemplate ? 'not-allowed' : 'pointer',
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
      return (
        <div key={field.key}>
          <label className="bm-label">{field.label}</label>
          <input
            type="number"
            value={value != null ? String(value) : ''}
            step={field.step || 1}
            min={field.min}
            max={field.max}
            onChange={(e) => {
              const parsed = parseFloat(e.target.value);
              handleConfigChange(field.key, Number.isNaN(parsed) ? 0 : parsed);
            }}
            className="bm-input"
          />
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

  return (
    <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* 顶部标题与保存操作栏 */}
      <div className="bm-card-header" style={{ marginBottom: 0, alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <BookOpen size={16} color="var(--color-primary)" />
              <span>排版样式模板管理</span>
            </h3>
            <span className="bm-tab-count">{templates.length}</span>
            {isConfigModified && <span className="bm-badge bm-badge-warning">有未保存修改</span>}
          </div>
          <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--color-text-secondary)', lineHeight: 1.5 }}>
            全站共用排版样式中心，保存后将同步应用于「标书导出」与「Word 排版」。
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
            disabled={configSaving || configLoading || !isConfigModified || isBuiltinTemplate}
            title={
              isBuiltinTemplate
                ? '内置标准模板不可直接覆盖，请先点击「复制为自定义模板」或「新建模板」'
                : '保存当前模板配置'
            }
            className="bm-btn bm-btn-primary bm-btn-sm"
          >
            <Save size={13} />
            <span>{configSaving ? '保存中...' : '保存配置'}</span>
          </button>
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
            <span className={`bm-badge ${isBuiltinTemplate ? 'bm-badge-neutral' : 'bm-badge-primary'}`}>
              {isBuiltinTemplate ? '内置只读' : '自定义可编辑'}
            </span>
          </div>

          <div className="bm-filter-bar">
            <button
              type="button"
              onClick={() => {
                setShowNewTemplate((prev) => !prev);
                setConfirmDelete(false);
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
              <span>复制为自定义模板</span>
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
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            flexWrap: 'wrap',
            fontSize: '12px',
            color: 'var(--color-text-secondary)',
          }}
        >
          <span>
            {activeTemplateInfo?.description
              ? `模板说明：${activeTemplateInfo.description}`
              : '自定义排版样式模板，支持全参数调整与保存。'}
          </span>
          <button
            type="button"
            onClick={handleToggleAllGroups}
            className="bm-btn bm-btn-ghost bm-btn-sm"
            style={{ height: '24px', padding: '0 8px', fontSize: '12px' }}
          >
            {allGroupsExpanded ? '收起全部参数组' : '展开全部参数组'}
          </button>
        </div>
      </div>

      {showNewTemplate && (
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
            将基于当前所选模板「{configTemplate}」的参数创建
          </span>
        </div>
      )}

      {isBuiltinTemplate && (
        <div className="bm-callout bm-callout-warning" style={{ padding: '9px 12px' }}>
          <Info size={14} style={{ flexShrink: 0 }} />
          <span>
            当前为只读内置模板，可浏览全部版式参数；点击上方「复制为自定义模板」或「新建模板」即可另存并编辑个性化参数。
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

      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {CONFIG_GROUPS.map((group) => {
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
                  disabled={isBuiltinTemplate || configLoading}
                  style={{
                    border: 'none',
                    margin: 0,
                    padding: isMobile ? '12px' : '16px 18px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '18px',
                    opacity: isBuiltinTemplate ? 0.72 : 1,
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
        })}
      </div>
    </section>
  );
}
