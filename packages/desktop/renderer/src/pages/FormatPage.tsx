import { useState, useRef, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  FileText,
  Upload,
  CheckCircle,
  AlertTriangle,
  Download,
  Settings,
  Eye,
  Wand2,
  Palette,
  Save,
  Plus,
  Trash2,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Copy,
  ArrowRight,
  Info,
  GitCompareArrows,
  Lock,
  Loader2,
  X,
} from 'lucide-react';
import { formatApi, tasksApi, getApiErrorMessage, type BackgroundTaskResponse } from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';

type FormatMode = 'format' | 'pdf' | 'check' | 'diff' | 'beautify';
type FormatSubMode = 'format' | 'pdf' | 'beautify';
type PageTab = 'format' | 'check' | 'diff' | 'revision' | 'config';

const FORMAT_SNAPSHOT_KEY = 'format:workspace';

interface FormatTaskProgress {
  taskId: string;
  tool: FormatMode | 'revision';
  progress: number;
  message: string;
  elapsedSeconds: number;
  filename?: string;
}

interface FormatWorkspaceSnapshot {
  pageTab?: PageTab;
  formatSubMode?: FormatSubMode;
  mode?: FormatMode;
  template?: string;
  fileName?: string;
  fileSize?: number;
  loading?: boolean;
  taskProgress?: FormatTaskProgress | null;
  error?: string;
  checkResult?: Record<string, unknown> | null;
  diffResult?: Record<string, unknown> | null;
  formatResult?: Record<string, unknown> | null;
  pdfResult?: Record<string, unknown> | null;
  beautifyResult?: Record<string, unknown> | null;
  revOrigFileName?: string;
  revOrigFileSize?: number;
  revNewFileName?: string;
  revNewFileSize?: number;
  revAuthor?: string;
  revLoading?: boolean;
  revTaskProgress?: FormatTaskProgress | null;
  revError?: string;
  revResult?: Record<string, unknown> | null;
}

function unwrapFormatBody(body: unknown): Record<string, unknown> {
  const b = body as Record<string, unknown>;
  if (b && typeof b === 'object' && b.data && typeof b.data === 'object') {
    return b.data as Record<string, unknown>;
  }
  return b || {};
}

function normalizeFormatTool(raw: unknown): FormatMode {
  const v = String(raw || '').toLowerCase();
  if (v === 'pdf' || v === 'check' || v === 'diff' || v === 'beautify') return v;
  return 'format';
}

// 模块级 File 对象引用缓存（跨 Tab 切换时保留浏览器内存中的 File 引用，避免重新选文件）
const cachedFormatFiles: {
  file: File | null;
  revOrigFile: File | null;
  revNewFile: File | null;
} = {
  file: null,
  revOrigFile: null,
  revNewFile: null,
};

let formatExecSeq = 0;
let formatRevSeq = 0;

interface FormatIssue {
  type: string;
  expected: string;
  actual: string;
  text_preview?: string;
  label?: string;
  detail?: string;
}

interface FormatDiff {
  location: string;
  property: string;
  expected: string;
  actual: string;
  label: string;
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

const DEFAULT_TEMPLATE_NAME = '通用标准标书';
const BUILTIN_TEMPLATES = ['通用标准标书', '政府采购标书', '工程建设标书', '技术标暗标', '信息化现代标书'];
const FALLBACK_TEMPLATES: Array<{ name: string; description: string }> = [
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
          { key: 'heading_number_format', label: '标题编号格式', type: 'select', options: HEADING_NUMBER_FORMAT_OPTIONS, optionLabels: HEADING_NUMBER_FORMAT_LABELS },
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

function parseInitialTab(rawTab: string | null): PageTab {
  if (rawTab === 'config' || rawTab === 'check' || rawTab === 'diff' || rawTab === 'revision') return rawTab;
  return 'format';
}

export default function FormatPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const exportStepAccess = getProjectWorkflowState(currentProject).getStep(3);

  const initialSnapshot = useTaskStore
    .getState()
    .getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY);
  const rawUrlTab = searchParams.get('tab');
  const initialTab = rawUrlTab
    ? parseInitialTab(rawUrlTab)
    : initialSnapshot?.pageTab ?? 'format';
  const initialSubMode: FormatSubMode = initialSnapshot?.formatSubMode ?? 'format';
  const [pageTab, setPageTab] = useState<PageTab>(initialTab);
  const [formatSubMode, setFormatSubMode] = useState<FormatSubMode>(initialSubMode);
  const [file, setFile] = useState<File | null>(() => cachedFormatFiles.file);
  const [template, setTemplate] = useState<string>(initialSnapshot?.template || DEFAULT_TEMPLATE_NAME);
  const [mode, setMode] = useState<FormatMode>(
    initialTab === 'check' ? 'check' : initialTab === 'diff' ? 'diff' : initialSubMode,
  );
  const [loading, setLoading] = useState<boolean>(Boolean(initialSnapshot?.loading));
  const [error, setError] = useState<string>(initialSnapshot?.error || '');
  const [checkResult, setCheckResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.checkResult ?? null,
  );
  const [diffResult, setDiffResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.diffResult ?? null,
  );
  const [formatResult, setFormatResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.formatResult ?? null,
  );
  const [pdfResult, setPdfResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.pdfResult ?? null,
  );
  const [beautifyResult, setBeautifyResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.beautifyResult ?? null,
  );
  const [templates, setTemplates] = useState<Array<{ name: string; description: string }>>(FALLBACK_TEMPLATES);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 双版本标书修订对比（Track Changes）
  const [revOrigFile, setRevOrigFile] = useState<File | null>(() => cachedFormatFiles.revOrigFile);
  const [revNewFile, setRevNewFile] = useState<File | null>(() => cachedFormatFiles.revNewFile);
  const [revAuthor, setRevAuthor] = useState<string>(initialSnapshot?.revAuthor || 'BidMaster-Pro');
  const [revLoading, setRevLoading] = useState<boolean>(Boolean(initialSnapshot?.revLoading));
  const [revError, setRevError] = useState<string>(initialSnapshot?.revError || '');
  const [revResult, setRevResult] = useState<Record<string, unknown> | null>(
    initialSnapshot?.revResult ?? null,
  );
  const [taskProgress, setTaskProgress] = useState<FormatTaskProgress | null>(
    initialSnapshot?.taskProgress ?? null,
  );
  const [revTaskProgress, setRevTaskProgress] = useState<FormatTaskProgress | null>(
    initialSnapshot?.revTaskProgress ?? null,
  );
  const revOrigInputRef = useRef<HTMLInputElement>(null);
  const revNewInputRef = useRef<HTMLInputElement>(null);
  const docPollTokenRef = useRef(0);
  const revPollTokenRef = useRef(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      docPollTokenRef.current += 1;
      revPollTokenRef.current += 1;
    };
  }, []);

  const workspaceSnapshot = useTaskStore(
    (s) => s.pageSnapshots[FORMAT_SNAPSHOT_KEY] as FormatWorkspaceSnapshot | undefined,
  );

  const patchWorkspaceSnapshot = useCallback((patch: Partial<FormatWorkspaceSnapshot>) => {
    useTaskStore.getState().setPageSnapshot(FORMAT_SNAPSHOT_KEY, patch);
  }, []);

  // 当卸载期间后台排版/转 PDF/修订对比完成时，自动同步最新结果到重新挂载的界面
  useEffect(() => {
    if (!workspaceSnapshot) return;
    if ('loading' in workspaceSnapshot) setLoading(Boolean(workspaceSnapshot.loading));
    if ('taskProgress' in workspaceSnapshot) setTaskProgress(workspaceSnapshot.taskProgress ?? null);
    if ('error' in workspaceSnapshot) setError(workspaceSnapshot.error || '');
    if ('checkResult' in workspaceSnapshot) setCheckResult(workspaceSnapshot.checkResult ?? null);
    if ('diffResult' in workspaceSnapshot) setDiffResult(workspaceSnapshot.diffResult ?? null);
    if ('formatResult' in workspaceSnapshot) setFormatResult(workspaceSnapshot.formatResult ?? null);
    if ('pdfResult' in workspaceSnapshot) setPdfResult(workspaceSnapshot.pdfResult ?? null);
    if ('beautifyResult' in workspaceSnapshot) setBeautifyResult(workspaceSnapshot.beautifyResult ?? null);
    if ('revLoading' in workspaceSnapshot) setRevLoading(Boolean(workspaceSnapshot.revLoading));
    if ('revTaskProgress' in workspaceSnapshot) setRevTaskProgress(workspaceSnapshot.revTaskProgress ?? null);
    if ('revError' in workspaceSnapshot) setRevError(workspaceSnapshot.revError || '');
    if ('revResult' in workspaceSnapshot) setRevResult(workspaceSnapshot.revResult ?? null);
  }, [workspaceSnapshot]);

  const applyDocFormatCompleted = useCallback(
    (tool: FormatMode, rawResult: unknown) => {
      const body = (rawResult && typeof rawResult === 'object' ? rawResult : {}) as Record<string, unknown>;
      if (body.success === false) {
        const errText = String(body.error || '文档处理失败');
        patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errText });
        if (mountedRef.current) {
          setLoading(false);
          setTaskProgress(null);
          setError(errText);
        }
        return;
      }
      const payload = unwrapFormatBody(body);
      const activeTpl =
        payload && typeof payload === 'object' && typeof (payload as Record<string, unknown>).active_template === 'string'
          ? String((payload as Record<string, unknown>).active_template).trim()
          : '';
      const patch: Partial<FormatWorkspaceSnapshot> = {
        loading: false,
        taskProgress: null,
        error: '',
        ...(activeTpl && (tool === 'check' || tool === 'diff') ? { template: activeTpl } : {}),
        checkResult: tool === 'check' ? payload : null,
        diffResult: tool === 'diff' ? payload : null,
        formatResult: tool === 'format' ? payload : null,
        pdfResult: tool === 'pdf' ? payload : null,
        beautifyResult: tool === 'beautify' ? payload : null,
      };
      patchWorkspaceSnapshot(patch);
      if (mountedRef.current) {
        setLoading(false);
        setTaskProgress(null);
        setError('');
        if (activeTpl && (tool === 'check' || tool === 'diff')) {
          setTemplate(activeTpl);
        }
        setCheckResult(tool === 'check' ? payload : null);
        setDiffResult(tool === 'diff' ? payload : null);
        setFormatResult(tool === 'format' ? payload : null);
        setPdfResult(tool === 'pdf' ? payload : null);
        setBeautifyResult(tool === 'beautify' ? payload : null);
      }
    },
    [patchWorkspaceSnapshot],
  );

  const pollDocFormatTask = useCallback(
    async (taskId: string, tool: FormatMode, initial?: FormatTaskProgress) => {
      const token = ++docPollTokenRef.current;
      if (initial) {
        setLoading(true);
        setTaskProgress(initial);
        patchWorkspaceSnapshot({ loading: true, taskProgress: initial, error: '' });
      }
      let firstLoop = Boolean(initial);
      while (mountedRef.current && docPollTokenRef.current === token) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || docPollTokenRef.current !== token) return;
        try {
          const res = await tasksApi.get(taskId);
          if (!mountedRef.current || docPollTokenRef.current !== token) return;
          const task = res.data;
          const resolvedTool = normalizeFormatTool(task.meta?.tool || tool);
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: FormatTaskProgress = {
              taskId,
              tool: resolvedTool,
              progress: typeof task.progress === 'number' ? task.progress : 0.1,
              message: task.progress_message || '正在处理文档...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
              filename: typeof task.meta?.filename === 'string' ? task.meta.filename : initial?.filename,
            };
            setLoading(true);
            setTaskProgress(nextProg);
            patchWorkspaceSnapshot({ loading: true, taskProgress: nextProg });
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            applyDocFormatCompleted(resolvedTool, task.result);
            return;
          }
          if (task.status === 'cancelled') {
            patchWorkspaceSnapshot({ loading: false, taskProgress: null });
            setLoading(false);
            setTaskProgress(null);
            return;
          }
          const errMsg = task.error || '文档处理失败';
          patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
          setLoading(false);
          setTaskProgress(null);
          setError(errMsg);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchWorkspaceSnapshot({ loading: false, taskProgress: null });
            if (mountedRef.current) {
              setLoading(false);
              setTaskProgress(null);
            }
            return;
          }
        }
      }
    },
    [applyDocFormatCompleted, patchWorkspaceSnapshot],
  );

  const pollRevisionTask = useCallback(
    async (taskId: string, initial?: FormatTaskProgress) => {
      const token = ++revPollTokenRef.current;
      if (initial) {
        setRevLoading(true);
        setRevTaskProgress(initial);
        patchWorkspaceSnapshot({ revLoading: true, revTaskProgress: initial, revError: '' });
      }
      let firstLoop = Boolean(initial);
      while (mountedRef.current && revPollTokenRef.current === token) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || revPollTokenRef.current !== token) return;
        try {
          const res = await tasksApi.get(taskId);
          if (!mountedRef.current || revPollTokenRef.current !== token) return;
          const task = res.data;
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: FormatTaskProgress = {
              taskId,
              tool: 'revision',
              progress: typeof task.progress === 'number' ? task.progress : 0.1,
              message: task.progress_message || '正在生成修订痕迹文档...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
              filename: typeof task.meta?.filename === 'string' ? task.meta.filename : initial?.filename,
            };
            setRevLoading(true);
            setRevTaskProgress(nextProg);
            patchWorkspaceSnapshot({ revLoading: true, revTaskProgress: nextProg });
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object' ? task.result : {}) as Record<string, unknown>;
            if (body.success === false) {
              const errMsg = String(body.error || '生成修订对比文档失败');
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg, revResult: null });
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError(errMsg);
              setRevResult(null);
            } else {
              const payload = unwrapFormatBody(body);
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '', revResult: payload });
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError('');
              setRevResult(payload);
            }
            return;
          }
          if (task.status === 'cancelled') {
            patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
            setRevLoading(false);
            setRevTaskProgress(null);
            return;
          }
          const errMsg = task.error || '生成修订对比文档失败';
          patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
          setRevLoading(false);
          setRevTaskProgress(null);
          setRevError(errMsg);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
            if (mountedRef.current) {
              setRevLoading(false);
              setRevTaskProgress(null);
            }
            return;
          }
        }
      }
    },
    [patchWorkspaceSnapshot],
  );

  const handleCancelFormatTask = useCallback(
    async (taskId: string, isRevision: boolean) => {
      if (isRevision) {
        revPollTokenRef.current += 1;
      } else {
        docPollTokenRef.current += 1;
      }
      try {
        await tasksApi.cancel(taskId);
      } catch {
        // 忽略已终态任务取消异常
      }
      useTaskStore.getState().markTaskConsumed(taskId);
      if (isRevision) {
        setRevLoading(false);
        setRevTaskProgress(null);
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
      } else {
        setLoading(false);
        setTaskProgress(null);
        patchWorkspaceSnapshot({ loading: false, taskProgress: null });
      }
    },
    [patchWorkspaceSnapshot],
  );

  // 挂载时自动恢复后台进行中或刚完成的 doc_format / doc_revision 任务
  useEffect(() => {
    let active = true;
    const restoreTasks = async () => {
      try {
        const res = await tasksApi.list({
          task_types: ['doc_format', 'doc_revision'],
          projectless_only: true,
        });
        if (!active || !mountedRef.current) return;
        const activeTasks = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
        const latestByType = res.data?.latest_by_type || {};

        const activeDoc = activeTasks.find((t) => t.task_type === 'doc_format');
        if (activeDoc?.task_id) {
          const tool = normalizeFormatTool(activeDoc.meta?.tool);
          const initProg: FormatTaskProgress = {
            taskId: activeDoc.task_id,
            tool,
            progress: typeof activeDoc.progress === 'number' ? activeDoc.progress : 0.1,
            message: activeDoc.progress_message || '正在后台处理文档...',
            elapsedSeconds: typeof activeDoc.elapsed_seconds === 'number' ? activeDoc.elapsed_seconds : 0,
            filename: typeof activeDoc.meta?.filename === 'string' ? activeDoc.meta.filename : undefined,
          };
          void pollDocFormatTask(activeDoc.task_id, tool, initProg);
        } else {
          const latestDoc = latestByType.doc_format;
          if (latestDoc?.task_id && !useTaskStore.getState().isTaskConsumed(latestDoc.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestDoc.task_id);
            const tool = normalizeFormatTool(latestDoc.meta?.tool);
            if (latestDoc.status === 'completed') {
              try {
                const full = await tasksApi.get(latestDoc.task_id);
                if (active && mountedRef.current) {
                  applyDocFormatCompleted(tool, full.data?.result);
                }
              } catch {
                // 忽略
              }
            } else if (latestDoc.status === 'failed' && latestDoc.error) {
              patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: latestDoc.error });
              setLoading(false);
              setTaskProgress(null);
              setError(latestDoc.error);
            } else {
              patchWorkspaceSnapshot({ loading: false, taskProgress: null });
              setLoading(false);
              setTaskProgress(null);
            }
          } else {
            const snap = useTaskStore.getState().getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY);
            if (snap?.loading || snap?.taskProgress) {
              patchWorkspaceSnapshot({ loading: false, taskProgress: null });
              setLoading(false);
              setTaskProgress(null);
            }
          }
        }

        const activeRev = activeTasks.find((t) => t.task_type === 'doc_revision');
        if (activeRev?.task_id) {
          const initProg: FormatTaskProgress = {
            taskId: activeRev.task_id,
            tool: 'revision',
            progress: typeof activeRev.progress === 'number' ? activeRev.progress : 0.1,
            message: activeRev.progress_message || '正在后台生成修订痕迹文档...',
            elapsedSeconds: typeof activeRev.elapsed_seconds === 'number' ? activeRev.elapsed_seconds : 0,
            filename: typeof activeRev.meta?.filename === 'string' ? activeRev.meta.filename : undefined,
          };
          void pollRevisionTask(activeRev.task_id, initProg);
        } else {
          const latestRev = latestByType.doc_revision;
          if (latestRev?.task_id && !useTaskStore.getState().isTaskConsumed(latestRev.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestRev.task_id);
            if (latestRev.status === 'completed') {
              try {
                const full = await tasksApi.get(latestRev.task_id);
                if (active && mountedRef.current) {
                  const body = (full.data?.result && typeof full.data.result === 'object'
                    ? full.data.result
                    : {}) as Record<string, unknown>;
                  if (body.success === false) {
                    const errMsg = String(body.error || '生成修订对比文档失败');
                    patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
                    setRevLoading(false);
                    setRevTaskProgress(null);
                    setRevError(errMsg);
                  } else {
                    const payload = unwrapFormatBody(body);
                    patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '', revResult: payload });
                    setRevLoading(false);
                    setRevTaskProgress(null);
                    setRevError('');
                    setRevResult(payload);
                  }
                }
              } catch {
                // 忽略
              }
            } else if (latestRev.status === 'failed' && latestRev.error) {
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: latestRev.error });
              setRevLoading(false);
              setRevTaskProgress(null);
              setRevError(latestRev.error);
            } else {
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
              setRevLoading(false);
              setRevTaskProgress(null);
            }
          } else {
            const snap = useTaskStore.getState().getPageSnapshot<FormatWorkspaceSnapshot>(FORMAT_SNAPSHOT_KEY);
            if (snap?.revLoading || snap?.revTaskProgress) {
              patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null });
              setRevLoading(false);
              setRevTaskProgress(null);
            }
          }
        }
      } catch {
        // 忽略任务探测失败
      }
    };
    void restoreTasks();
    return () => {
      active = false;
    };
  }, [applyDocFormatCompleted, patchWorkspaceSnapshot, pollDocFormatTask, pollRevisionTask]);

  const [configTemplate, setConfigTemplate] = useState<string>(DEFAULT_TEMPLATE_NAME);
  const [configData, setConfigData] = useState<Record<string, unknown>>({});
  const [configOriginal, setConfigOriginal] = useState<Record<string, unknown>>({});
  const [configSaving, setConfigSaving] = useState(false);
  const [configMessage, setConfigMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [newTemplateName, setNewTemplateName] = useState('');
  const [showNewTemplate, setShowNewTemplate] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({
    page_margins: true,
    headings: true,
    body_paragraph: true,
    header_footer_table: true,
  });

  useEffect(() => {
    const urlTab = searchParams.get('tab');
    if (urlTab === 'config' || urlTab === 'format' || urlTab === 'check' || urlTab === 'diff' || urlTab === 'revision') {
      setPageTab(urlTab);
      if (urlTab === 'check') setMode('check');
      else if (urlTab === 'diff') setMode('diff');
      else if (urlTab === 'format') setMode(formatSubMode);
    }
  }, [searchParams, formatSubMode]);

  const handleSelectTab = (nextTab: PageTab) => {
    const nextMode: FormatMode =
      nextTab === 'check' ? 'check' : nextTab === 'diff' ? 'diff' : nextTab === 'format' ? formatSubMode : mode;
    setPageTab(nextTab);
    setError('');
    setMode(nextMode);
    patchWorkspaceSnapshot({ pageTab: nextTab, mode: nextMode, error: '' });

    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', nextTab);
    setSearchParams(nextParams, { replace: true });
  };

  const handleSelectSubMode = (sub: FormatSubMode) => {
    setFormatSubMode(sub);
    setMode(sub);
    setError('');
    patchWorkspaceSnapshot({ formatSubMode: sub, mode: sub, error: '' });
  };

  const loadTemplates = useCallback(async () => {
    try {
      const res = await formatApi.listTemplates();
      const list = res.data.templates || [];
      setTemplates(list.length > 0 ? list : FALLBACK_TEMPLATES);
    } catch (e) {
      console.error('加载模板列表失败', e);
    }
  }, []);

  const loadTemplateConfig = useCallback(async (name: string) => {
    try {
      const res = await formatApi.getTemplate(name);
      const cfg = res.data.config || {};
      setConfigData({ ...cfg });
      setConfigOriginal({ ...cfg });
    } catch (e) {
      console.error('加载模板配置失败', e);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  useEffect(() => {
    if (pageTab === 'config') {
      void loadTemplateConfig(configTemplate);
    }
  }, [configTemplate, pageTab, loadTemplateConfig]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    try {
      const selected = e.target.files?.[0];
      if (!selected) return;
      if (!selected.name.toLowerCase().endsWith('.docx')) {
        setError('请上传 .docx 格式的 Word 文件');
        patchWorkspaceSnapshot({ error: '请上传 .docx 格式的 Word 文件' });
        return;
      }
      // 重选文件时递增请求序号并重置 loading，防止旧文件在途请求返回后覆写新文件结果
      formatExecSeq += 1;
      cachedFormatFiles.file = selected;
      setFile(selected);
      setLoading(false);
      setError('');
      setCheckResult(null);
      setDiffResult(null);
      setFormatResult(null);
      setPdfResult(null);
      setBeautifyResult(null);
      patchWorkspaceSnapshot({
        fileName: selected.name,
        fileSize: selected.size,
        loading: false,
        error: '',
        checkResult: null,
        diffResult: null,
        formatResult: null,
        pdfResult: null,
        beautifyResult: null,
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleExecute = async () => {
    if (!file) {
      setError('请先上传 .docx 文件');
      patchWorkspaceSnapshot({ error: '请先上传 .docx 文件' });
      return;
    }
    const seq = ++formatExecSeq;
    const targetMode = mode;
    const targetTemplate = template;
    const targetFile = file;

    setLoading(true);
    setError('');
    setCheckResult(null);
    setDiffResult(null);
    setFormatResult(null);
    setPdfResult(null);
    setBeautifyResult(null);
    patchWorkspaceSnapshot({
      loading: true,
      mode: targetMode,
      template: targetTemplate,
      fileName: targetFile.name,
      fileSize: targetFile.size,
      taskProgress: null,
      error: '',
      checkResult: null,
      diffResult: null,
      formatResult: null,
      pdfResult: null,
      beautifyResult: null,
    });

    try {
      const res =
        targetMode === 'check'
          ? await formatApi.checkFormat(targetFile, targetTemplate, { asyncMode: true })
          : targetMode === 'diff'
            ? await formatApi.diffFormat(targetFile, targetTemplate, { asyncMode: true })
            : targetMode === 'beautify'
              ? await formatApi.beautify(targetFile, { asyncMode: true })
              : targetMode === 'pdf'
                ? await formatApi.exportPdf(targetFile, targetTemplate, { asyncMode: true })
                : await formatApi.format(targetFile, targetTemplate, 'format', { asyncMode: true });

      if (formatExecSeq !== seq) return;
      const body = (res.data || {}) as Record<string, unknown>;
      if (typeof body.task_id === 'string' && body.task_id) {
        const taskId = body.task_id;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'doc_format',
          status: (body.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.08,
          progress_message: '正在提交文档处理任务...',
          project_id: null,
          meta: { tool: targetMode, filename: targetFile.name },
        });
        const initProg: FormatTaskProgress = {
          taskId,
          tool: targetMode,
          progress: 0.08,
          message: '正在初始化文档处理任务...',
          elapsedSeconds: 0,
          filename: targetFile.name,
        };
        await pollDocFormatTask(taskId, targetMode, initProg);
        return;
      }

      // 兼容旧后端同步响应
      applyDocFormatCompleted(targetMode, body);
    } catch (e: unknown) {
      if (formatExecSeq !== seq) return;
      const errMsg = getApiErrorMessage(e, '操作失败');
      patchWorkspaceSnapshot({ loading: false, taskProgress: null, error: errMsg });
      if (mountedRef.current) {
        setError(errMsg);
        setLoading(false);
        setTaskProgress(null);
      }
    }
  };

  const handleConfigChange = (key: string, value: unknown) => {
    setConfigData(prev => ({ ...prev, [key]: value }));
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
      setConfigOriginal({ ...configData });
      setConfigMessage({ type: 'success', text: `模板 "${configTemplate}" 保存成功` });
      await loadTemplates();
    } catch (e: unknown) {
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '保存模板失败') });
    } finally {
      setConfigSaving(false);
    }
  };

  const handleResetConfig = () => {
    setConfigData({ ...configOriginal });
    setConfigMessage(null);
  };

  const handleCreateTemplate = async () => {
    if (!newTemplateName.trim()) return;
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      await formatApi.saveTemplate(newTemplateName.trim(), configData);
      setConfigTemplate(newTemplateName.trim());
      setShowNewTemplate(false);
      setNewTemplateName('');
      setConfigMessage({ type: 'success', text: `模板 "${newTemplateName.trim()}" 创建成功` });
      await loadTemplates();
    } catch (e: unknown) {
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '创建模板失败') });
    } finally {
      setConfigSaving(false);
    }
  };

  const handleDuplicateTemplate = async () => {
    const newName = `${configTemplate}_副本`;
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      await formatApi.saveTemplate(newName, configData);
      setConfigTemplate(newName);
      setConfigMessage({ type: 'success', text: `已复制为模板 "${newName}"` });
      await loadTemplates();
    } catch (e: unknown) {
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '复制模板失败') });
    } finally {
      setConfigSaving(false);
    }
  };

  const handleDeleteTemplate = async () => {
    if (BUILTIN_TEMPLATES.includes(configTemplate)) {
      setConfigMessage({ type: 'error', text: '内置模板不可删除' });
      return;
    }
    setConfigSaving(true);
    setConfigMessage(null);
    try {
      const res = await formatApi.deleteTemplate(configTemplate);
      if (res.data.success === false) {
        setConfigMessage({ type: 'error', text: res.data.error || '删除失败' });
      } else {
        if (template === configTemplate) {
          setTemplate(DEFAULT_TEMPLATE_NAME);
        }
        setConfigTemplate(DEFAULT_TEMPLATE_NAME);
        setConfigMessage({ type: 'success', text: '模板已删除' });
        await loadTemplates();
      }
    } catch (e: unknown) {
      setConfigMessage({ type: 'error', text: getApiErrorMessage(e, '删除模板失败') });
    } finally {
      setConfigSaving(false);
    }
  };

  const toggleGroup = (key: string) => {
    setExpandedGroups(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const isConfigModified = Object.keys(configData).some(
    k => JSON.stringify(configData[k]) !== JSON.stringify(configOriginal[k])
  );

  const isBuiltinTemplate = BUILTIN_TEMPLATES.includes(configTemplate);

  const formatSubOptions: Array<{ key: FormatSubMode; label: string; icon: React.ReactNode; desc: string }> = [
    { key: 'format', label: '一键排版 (.docx)', icon: <Wand2 size={14} />, desc: '按选定样式模板自动重排 Word' },
    { key: 'pdf', label: '排版转 PDF', icon: <FileText size={14} />, desc: '应用模板并输出带目录书签的 PDF' },
    { key: 'beautify', label: '深度精细美化', icon: <Palette size={14} />, desc: '清理重复编号、精修多级小标题与段落缩进' },
  ];

  const getExecuteLabel = (): string => {
    if (loading) return '处理中...';
    if (mode === 'check') return '开始格式检查';
    if (mode === 'diff') return '执行前后对比';
    if (mode === 'pdf') return '排版并导出 PDF';
    if (mode === 'beautify') return '执行深度精细美化';
    return '开始一键排版';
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
              height: 'var(--control-height)',
              padding: '0 12px',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--color-border)',
              background: value ? '#f8fbff' : 'var(--color-surface-subtle)',
              cursor: 'pointer',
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
                cursor: 'pointer',
                accentColor: 'var(--color-primary)',
                flexShrink: 0,
              }}
            />
          </label>
        </div>
      );
    }

    if (field.type === 'select') {
      return (
        <div key={field.key}>
          <label className="bm-label">{field.label}</label>
          <select
            value={String(value || '')}
            onChange={(e) => handleConfigChange(field.key, e.target.value)}
            className="bm-select"
          >
            {field.options?.map(opt => (
              <option key={opt} value={opt}>{field.optionLabels?.[opt] || opt}</option>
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
            onChange={(e) => handleConfigChange(field.key, parseFloat(e.target.value) || 0)}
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

  const renderCheckResult = () => {
    if (!checkResult) return null;
    const data = checkResult as Record<string, unknown>;
    const issues = (data.issues || []) as FormatIssue[];
    const complianceRate = (data.compliance_rate as number) || 0;
    const fontIssues = (data.font_issues as number) || 0;
    const sizeIssues = (data.size_issues as number) || 0;
    const marginIssues = (data.margin_issues as number) || 0;

    const rateAccent = complianceRate >= 90
      ? 'bm-kpi-accent-success'
      : complianceRate >= 60
        ? 'bm-kpi-accent-warning'
        : 'bm-kpi-accent-danger';
    const rateColor = complianceRate >= 90
      ? 'var(--color-success)'
      : complianceRate >= 60
        ? 'var(--color-warning)'
        : 'var(--color-danger)';

    const getIssueTypeMeta = (type: string): { label: string; cls: string } => {
      if (type === 'font_mismatch') return { label: '字体', cls: 'bm-badge-danger' };
      if (type === 'size_mismatch') return { label: '字号', cls: 'bm-badge-warning' };
      if (type === 'indent_missing') return { label: '缩进', cls: 'bm-badge-primary' };
      if (type === 'bold_mismatch') return { label: '加粗', cls: 'bm-badge-neutral' };
      return { label: '边距', cls: 'bm-badge-primary' };
    };

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-kpi-grid">
          <div className={`bm-kpi-card ${rateAccent}`}>
            <span className="bm-kpi-label">合规率</span>
            <div className="bm-kpi-value" style={{ color: rateColor }}>{complianceRate}%</div>
            <span className="bm-kpi-meta">模板符合程度</span>
          </div>
          <div className={`bm-kpi-card ${fontIssues > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">字体问题</span>
            <div className="bm-kpi-value" style={{ color: fontIssues > 0 ? 'var(--color-danger)' : 'var(--color-text)' }}>
              {fontIssues}
            </div>
            <span className="bm-kpi-meta">{fontIssues > 0 ? '需统一字体族' : '全部符合'}</span>
          </div>
          <div className={`bm-kpi-card ${sizeIssues > 0 ? 'bm-kpi-accent-warning' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">字号问题</span>
            <div className="bm-kpi-value" style={{ color: sizeIssues > 0 ? 'var(--color-warning)' : 'var(--color-text)' }}>
              {sizeIssues}
            </div>
            <span className="bm-kpi-meta">{sizeIssues > 0 ? '字号存在偏差' : '全部符合'}</span>
          </div>
          <div className={`bm-kpi-card ${marginIssues > 0 ? 'bm-kpi-accent-primary' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">边距问题</span>
            <div className="bm-kpi-value" style={{ color: marginIssues > 0 ? 'var(--color-primary)' : 'var(--color-text)' }}>
              {marginIssues}
            </div>
            <span className="bm-kpi-meta">{marginIssues > 0 ? '版心需校准' : '全部符合'}</span>
          </div>
        </div>

        {issues.length > 0 ? (
          <div>
            <div className="bm-card-header" style={{ marginBottom: '10px' }}>
              <h4 className="bm-section-title" style={{ fontSize: '14px' }}>问题详情</h4>
              <span className="bm-section-meta">
                共 {issues.length} 处{issues.length > 50 ? '（展示前 50 处）' : ''}
              </span>
            </div>
            <div className="bm-table-wrap" style={{ maxHeight: '360px', overflowY: 'auto' }}>
              <table className="bm-table">
                <thead>
                  <tr>
                    <th style={{ width: '82px' }}>类型</th>
                    <th style={{ width: '130px' }}>期望值</th>
                    <th style={{ width: '130px' }}>实际值</th>
                    <th>文本位置与预览</th>
                  </tr>
                </thead>
                <tbody>
                  {issues.slice(0, 50).map((issue, idx) => {
                    const meta = getIssueTypeMeta(issue.type);
                    return (
                      <tr key={idx}>
                        <td>
                          <span className={`bm-badge ${meta.cls}`}>{meta.label}</span>
                        </td>
                        <td style={{ color: 'var(--color-text)', fontWeight: 500 }}>{issue.expected}</td>
                        <td style={{ color: 'var(--color-danger)', fontWeight: 500 }}>{issue.actual}</td>
                        <td style={{ color: 'var(--color-text-secondary)', maxWidth: '240px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {issue.text_preview || issue.detail || '-'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="bm-callout bm-callout-success">
            <CheckCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>未检出格式不合规问题，当前文档符合所选排版样式模板规范。</span>
          </div>
        )}
      </div>
    );
  };

  const renderDiffResult = () => {
    if (!diffResult) return null;
    const data = diffResult as Record<string, unknown>;
    const diffs = (data.diffs || []) as FormatDiff[];
    const diffCount = (data.diff_count as number) || 0;
    const autoFixable = (data.auto_fixable as number) || 0;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' }}>
          <div className={`bm-kpi-card ${diffCount > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-success'}`}>
            <span className="bm-kpi-label">检出格式差异</span>
            <div className="bm-kpi-value" style={{ color: diffCount > 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>
              {diffCount}{' '}
              <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>处</span>
            </div>
            <span className="bm-kpi-meta">与目标模板标准逐项比对结果</span>
          </div>
          <div className={`bm-kpi-card ${autoFixable > 0 ? 'bm-kpi-accent-success' : 'bm-kpi-accent-neutral'}`}>
            <span className="bm-kpi-label">支持一键自动修正</span>
            <div className="bm-kpi-value" style={{ color: autoFixable > 0 ? 'var(--color-success)' : 'var(--color-text)' }}>
              {autoFixable}{' '}
              <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>处</span>
            </div>
            <span className="bm-kpi-meta">可切回「一键排版」自动对齐</span>
          </div>
        </div>

        {diffs.length > 0 ? (
          <div>
            <div className="bm-card-header" style={{ marginBottom: '10px' }}>
              <h4 className="bm-section-title" style={{ fontSize: '14px' }}>差异明细对照</h4>
              <span className="bm-section-meta">
                共 {diffs.length} 处{diffs.length > 100 ? '（展示前 100 处）' : ''}
              </span>
            </div>
            <div className="bm-table-wrap" style={{ maxHeight: '400px', overflowY: 'auto' }}>
              <table className="bm-table">
                <thead>
                  <tr>
                    <th>定位位置</th>
                    <th style={{ width: '110px' }}>样式属性</th>
                    <th style={{ width: '140px' }}>模板期望</th>
                    <th style={{ width: '140px' }}>文档实际</th>
                  </tr>
                </thead>
                <tbody>
                  {diffs.slice(0, 100).map((diff, idx) => (
                    <tr key={idx}>
                      <td style={{ color: 'var(--color-text-body)', maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {diff.location}
                      </td>
                      <td>
                        <span className="bm-badge bm-badge-neutral">{diff.property}</span>
                      </td>
                      <td style={{ color: 'var(--color-success)', fontWeight: 500 }}>{diff.expected}</td>
                      <td style={{ color: 'var(--color-danger)', fontWeight: 500 }}>{diff.actual}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="bm-callout bm-callout-success">
            <CheckCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>文档与目标模板完全一致，未发现需要调整的格式差异。</span>
          </div>
        )}
      </div>
    );
  };

  const renderFormatResult = () => {
    if (!formatResult) return null;
    const data = formatResult as Record<string, unknown>;
    const stats = (data.stats as Record<string, unknown>) || {};

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
            <CheckCircle size={17} />
            <span>一键排版已完成，已应用模板「{template}」规范</span>
          </div>
          {data.output_path ? (
            <button
              type="button"
              onClick={async () => {
                const path = data.output_path as string;
                try {
                  const res = await formatApi.downloadFile(path);
                  const blob = new Blob([res.data as unknown as BlobPart], {
                    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = (data.file_name as string) || 'formatted.docx';
                  link.click();
                  URL.revokeObjectURL(url);
                } catch {
                  setError('下载失败：文件不存在或已过期');
                }
              }}
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              <Download size={14} />
              <span>下载排版后文件</span>
            </button>
          ) : null}
        </div>

        <div className="bm-kpi-grid">
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">处理段落</span>
            <div className="bm-kpi-value">{(stats.paragraphs as number) || 0}</div>
            <span className="bm-kpi-meta">总扫描段落数</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">标题格式化</span>
            <div className="bm-kpi-value">{(stats.headings as number) || 0}</div>
            <span className="bm-kpi-meta">大纲与层级对齐</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">正文格式化</span>
            <div className="bm-kpi-value">{(stats.body as number) || 0}</div>
            <span className="bm-kpi-meta">字体行距与缩进</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">表格格式化</span>
            <div className="bm-kpi-value">{(stats.tables as number) || 0}</div>
            <span className="bm-kpi-meta">表头与统一边框</span>
          </div>
        </div>
      </div>
    );
  };

  const renderPdfResult = () => {
    if (!pdfResult) return null;
    const data = pdfResult as Record<string, unknown>;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
            <CheckCircle size={17} />
            <span>排版转 PDF 已完成</span>
          </div>
          {data.output_path ? (
            <button
              type="button"
              onClick={async () => {
                const path = data.output_path as string;
                try {
                  const res = await formatApi.downloadFile(path);
                  const blob = new Blob([res.data as unknown as BlobPart], {
                    type: 'application/pdf',
                  });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = (data.file_name as string) || 'formatted.pdf';
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 3000);
                } catch {
                  setError('下载失败：文件不存在或已过期');
                }
              }}
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              <Download size={14} />
              <span>下载 PDF 文件</span>
            </button>
          ) : null}
        </div>

        <div className="bm-kpi-grid bm-kpi-grid-3">
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">总页数</span>
            <div className="bm-kpi-value">{Number(data.page_count || 0)}</div>
            <span className="bm-kpi-meta">导出成稿页数</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">目录书签</span>
            <div className="bm-kpi-value">{Number(data.bookmark_count || 0)}</div>
            <span className="bm-kpi-meta">已嵌入 PDF 大纲</span>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">转换方式</span>
            <div className="bm-kpi-value" style={{ fontSize: '18px' }}>
              {String(data.method || 'auto') === 'auto' ? '自动转换' : String(data.method)}
            </div>
            <span className="bm-kpi-meta">标准排版转 PDF</span>
          </div>
        </div>
      </div>
    );
  };

  const renderBeautifyResult = () => {
    if (!beautifyResult) return null;
    const data = beautifyResult as Record<string, unknown>;
    const report = (data.report as Record<string, unknown>) || {};

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
            <Palette size={17} />
            <span>深度精细美化已完成</span>
          </div>
          {data.output_path ? (
            <button
              type="button"
              onClick={async () => {
                const path = data.output_path as string;
                try {
                  const res = await formatApi.downloadFile(path);
                  const blob = new Blob([res.data as unknown as BlobPart], {
                    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = (data.file_name as string) || 'formatted.docx';
                  link.click();
                  URL.revokeObjectURL(url);
                } catch {
                  setError('下载失败：文件不存在或已过期');
                }
              }}
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              <Download size={14} />
              <span>下载美化后文件</span>
            </button>
          ) : null}
        </div>

        <div className="bm-kpi-grid bm-kpi-grid-3">
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">四级标题美化</span>
            <div className="bm-kpi-value">{(report.h4_applied as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-primary">
            <span className="bm-kpi-label">五级标题美化</span>
            <div className="bm-kpi-value">{(report.h5_applied as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">重复前缀清理</span>
            <div className="bm-kpi-value">{(report.dup_stripped as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-neutral">
            <span className="bm-kpi-label">正文缩进应用</span>
            <div className="bm-kpi-value">{(report.body_indent as number) || 0}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">编号优化</span>
            <div className="bm-kpi-value">{((report.num_optimizations as unknown[]) || []).length}</div>
          </div>
          <div className="bm-kpi-card bm-kpi-accent-success">
            <span className="bm-kpi-label">样式优化</span>
            <div className="bm-kpi-value">{((report.style_optimizations as unknown[]) || []).length}</div>
          </div>
        </div>
      </div>
    );
  };

  const renderDocumentWorkspace = () => {
    const hasAnyResult = Boolean(
      (pageTab === 'check' && checkResult) ||
      (pageTab === 'diff' && diffResult) ||
      (pageTab === 'format' && (formatResult || pdfResult || beautifyResult))
    );

    const workspaceTitle =
      pageTab === 'check'
        ? '格式合规检查结果'
        : pageTab === 'diff'
          ? '排版前后差异对照'
          : '处理与导出结果';

    const emptyHint =
      pageTab === 'check'
        ? '上传 .docx 文档并点击「开始格式检查」，将按所选模板逐项检出字体、字号与边距偏差'
        : pageTab === 'diff'
          ? '上传 .docx 文档并点击「执行前后对比」，查看文档与目标模板之间的逐处属性差异'
          : '上传 .docx 文档并选择输出方式后，点击左侧执行按钮即可生成规范标书';

    return (
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(320px, 410px) minmax(0, 1fr)',
          gap: '18px',
          alignItems: 'start',
        }}
      >
        {/* Left Control Card */}
        <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="bm-card-header" style={{ marginBottom: 0 }}>
            <h3 className="bm-section-title">
              <Upload size={16} color="var(--color-primary)" />
              <span>文档上传与参数</span>
            </h3>
            {file && <span className="bm-badge bm-badge-success">已就绪</span>}
          </div>

          <div
            onClick={() => {
              if (!loading) fileInputRef.current?.click();
            }}
            style={{
              border: file ? '1.5px solid var(--color-success-border)' : '1.5px dashed var(--color-border-strong)',
              borderRadius: '10px',
              padding: '28px 18px',
              textAlign: 'center',
              cursor: loading ? 'not-allowed' : 'pointer',
              opacity: loading ? 0.72 : 1,
              transition: 'all var(--transition-fast)',
              background: file ? '#f7fdf9' : 'var(--color-surface-subtle)',
            }}
          >
            <Upload
              size={28}
              color={file ? 'var(--color-success)' : 'var(--color-text-muted)'}
              style={{ margin: '0 auto 10px' }}
            />
            <div style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
              {file ? file.name : '点击选择 .docx Word 文件'}
            </div>
            <div
              style={{
                fontSize: '12px',
                color: file ? 'var(--color-success)' : 'var(--color-text-secondary)',
                marginTop: '4px',
              }}
            >
              {file ? `文件大小：${(file.size / 1024).toFixed(1)} KB（点击可重新选择）` : '仅支持 .docx 格式，切换标签页将自动保留当前文件'}
            </div>
          </div>
          <input ref={fileInputRef} type="file" accept=".docx" disabled={loading} onChange={handleFileChange} style={{ display: 'none' }} />

          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <label className="bm-label" style={{ marginBottom: 0 }}>目标样式模板</label>
              <button
                type="button"
                onClick={() => {
                  setConfigTemplate(template);
                  handleSelectTab('config');
                }}
                className="bm-btn bm-btn-ghost bm-btn-sm"
                style={{ height: '24px', padding: '0 6px', color: 'var(--color-primary)' }}
              >
                <Settings size={12} />
                <span>编辑此模板</span>
              </button>
            </div>
            <select
              value={template}
              onChange={(e) => {
                setTemplate(e.target.value);
                patchWorkspaceSnapshot({ template: e.target.value });
              }}
              className="bm-select"
            >
              {(templates.length > 0 ? templates : FALLBACK_TEMPLATES).map(t => (
                <option key={t.name} value={t.name}>
                  {t.description ? `${t.name}（${t.description}）` : t.name}
                </option>
              ))}
            </select>
          </div>

          {pageTab === 'format' && (
            <div>
              <span className="bm-label" style={{ marginBottom: '8px' }}>输出与处理方式</span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {formatSubOptions.map(opt => {
                  const selected = formatSubMode === opt.key;
                  const subTips: Record<FormatSubMode, string> = {
                    format: '最常用：统一全篇标题字号、正文行距、首行缩进与页眉页脚，直接下载排好版的 .docx 文档。',
                    pdf: '先按模板把 Word 排整齐，再自动转成版面锁定的正式 PDF（适合最终封标打印或电子投标系统上传）。',
                    beautify: '进阶美化：除常规字体行距外，还会把全文表格边框底纹、单元格内边距与多级编号修得更工整美观。',
                  };
                  return (
                    <Tooltip key={opt.key} display="block" title={opt.label} content={subTips[opt.key]}>
                      <button
                        type="button"
                        onClick={() => handleSelectSubMode(opt.key)}
                        style={{
                          width: '100%',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          padding: '10px 12px',
                          borderRadius: '9px',
                          border: selected ? '1.5px solid var(--color-primary)' : '1px solid var(--color-border)',
                          background: selected ? '#f8fbff' : 'var(--color-surface)',
                          boxShadow: selected ? '0 0 0 3px rgba(37, 99, 235, 0.10)' : 'none',
                          cursor: 'pointer',
                          textAlign: 'left',
                          transition: 'all var(--transition-fast)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                          <span
                            style={{
                              width: '28px',
                              height: '28px',
                              borderRadius: '7px',
                              background: selected ? 'var(--color-primary-light)' : 'var(--color-surface-muted)',
                              color: selected ? 'var(--color-primary)' : 'var(--color-text-secondary)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                            }}
                          >
                            {opt.icon}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: '13px', fontWeight: 600, color: selected ? 'var(--color-primary)' : 'var(--color-text)' }}>
                              {opt.label}
                            </div>
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '1px' }}>
                              {opt.desc}
                            </div>
                          </div>
                        </div>
                        <span
                          aria-hidden="true"
                          style={{
                            width: '14px',
                            height: '14px',
                            borderRadius: '50%',
                            border: selected ? '4px solid var(--color-primary)' : '1.5px solid var(--color-border-strong)',
                            background: 'var(--color-surface)',
                            flexShrink: 0,
                          }}
                        />
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={() => void handleExecute()}
            disabled={loading || !file}
            className="bm-btn bm-btn-primary bm-btn-lg"
            style={{ width: '100%' }}
          >
            {pageTab === 'check' ? <CheckCircle size={15} /> : pageTab === 'diff' ? <Eye size={15} /> : <Wand2 size={15} />}
            <span>{getExecuteLabel()}</span>
          </button>
        </section>

        {/* Right Results Card */}
        <section className="bm-card bm-card-pad" style={{ minHeight: '360px' }}>
          <div className="bm-card-header">
            <h3 className="bm-section-title">
              <FileText size={16} color="var(--color-primary)" />
              <span>{workspaceTitle}</span>
            </h3>
            {file && (
              <span className="bm-section-meta" style={{ maxWidth: '260px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                当前文件：{file.name}
              </span>
            )}
          </div>

          {error && (
            <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{error}</span>
            </div>
          )}

          {loading && (() => {
            const pct = Math.min(100, Math.max(5, Math.round((taskProgress?.progress ?? 0.1) * 100)));
            return (
              <div
                style={{
                  padding: '16px',
                  borderRadius: '10px',
                  border: '1px solid var(--color-primary-border)',
                  background: '#f8fbff',
                  marginBottom: '16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '13.5px', color: 'var(--color-primary-hover)' }}>
                    <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                    <span>{taskProgress?.message || '正在后台处理文档，请稍候...'}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {pct}%
                    </span>
                    {typeof taskProgress?.elapsedSeconds === 'number' && taskProgress.elapsedSeconds > 0 && (
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                        已耗时 {taskProgress.elapsedSeconds.toFixed(1)}s
                      </span>
                    )}
                    {taskProgress?.taskId && (
                      <button
                        type="button"
                        onClick={() => void handleCancelFormatTask(taskProgress.taskId, false)}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                        style={{ height: '24px', padding: '0 8px' }}
                      >
                        <X size={12} />
                        <span>取消</span>
                      </button>
                    )}
                  </div>
                </div>
                <div
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  style={{
                    width: '100%',
                    height: '7px',
                    borderRadius: '999px',
                    background: 'var(--color-surface-muted)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${pct}%`,
                      height: '100%',
                      borderRadius: '999px',
                      background: 'var(--color-primary)',
                      transition: 'width 240ms ease',
                    }}
                  />
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                  切换其他标签页不会中断当前处理，完成后结果与下载按钮将自动保留。
                </div>
              </div>
            );
          })()}

          {!hasAnyResult && !error && !loading && (
            <div className="bm-empty" style={{ padding: '56px 24px' }}>
              <FileText size={38} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
              <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-body)', marginBottom: '6px' }}>
                等待执行操作
              </div>
              <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', maxWidth: '380px', lineHeight: 1.6 }}>
                {emptyHint}
              </div>
            </div>
          )}

          {pageTab === 'check' && renderCheckResult()}
          {pageTab === 'diff' && renderDiffResult()}
          {pageTab === 'format' && (
            <>
              {renderFormatResult()}
              {renderPdfResult()}
              {renderBeautifyResult()}
            </>
          )}
        </section>
      </div>
    );
  };

  const renderConfigTab = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div
        className="bm-callout bm-callout-info"
        style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Info size={15} style={{ flexShrink: 0 }} />
          <span>
            此处配置并保存的样式模板为全站共用，在「Step 3 标书导出」与「一键排版 / 检查 / 对比」中均可直接选用。
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span
            className={`bm-badge ${currentProject ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
            style={{ maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title={currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
          >
            {currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
          </span>
          <button
            type="button"
            disabled={!exportStepAccess.unlocked}
            onClick={() => {
              if (exportStepAccess.unlocked) navigate('/export');
            }}
            title={exportStepAccess.unlocked ? '前往第 3 步：标书导出' : exportStepAccess.disabledReason}
            className="bm-btn bm-btn-soft bm-btn-sm"
            style={{ cursor: exportStepAccess.unlocked ? 'pointer' : 'not-allowed' }}
          >
            <span>前往标书导出使用模板</span>
            {exportStepAccess.unlocked ? <ArrowRight size={12} /> : <Lock size={12} />}
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '296px minmax(0, 1fr)', gap: '18px', alignItems: 'start' }}>
        {/* Left Sidebar: Template Management */}
        <aside className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <h3 className="bm-section-title">
            <Settings size={16} color="var(--color-primary)" />
            <span>模板管理</span>
          </h3>

          <div>
            <label className="bm-label">当前编辑模板</label>
            <select
              value={configTemplate}
              onChange={(e) => setConfigTemplate(e.target.value)}
              className="bm-select"
            >
              {(templates.length > 0 ? templates : FALLBACK_TEMPLATES).map(t => (
                <option key={t.name} value={t.name}>
                  {BUILTIN_TEMPLATES.includes(t.name) ? `${t.name}（内置）` : t.name}
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <button
              type="button"
              onClick={() => setShowNewTemplate(true)}
              className="bm-btn bm-btn-secondary"
              style={{ width: '100%' }}
            >
              <Plus size={14} />
              <span>新建模板</span>
            </button>
            <button
              type="button"
              onClick={() => void handleDuplicateTemplate()}
              className="bm-btn bm-btn-secondary"
              style={{ width: '100%' }}
            >
              <Copy size={14} />
              <span>复制为自定义模板</span>
            </button>
            <button
              type="button"
              onClick={() => void handleDeleteTemplate()}
              disabled={isBuiltinTemplate}
              className="bm-btn bm-btn-danger"
              style={{ width: '100%' }}
            >
              <Trash2 size={14} />
              <span>删除模板</span>
            </button>
          </div>

          {showNewTemplate && (
            <div
              style={{
                padding: '12px',
                border: '1px solid var(--color-primary-border)',
                borderRadius: '10px',
                background: 'var(--color-primary-light)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <label className="bm-label" style={{ marginBottom: 0 }}>新模板名称</label>
              <input
                type="text"
                value={newTemplateName}
                onChange={(e) => setNewTemplateName(e.target.value)}
                placeholder="如：集团商务标标准版"
                className="bm-input bm-input-sm"
                style={{ background: 'var(--color-surface)' }}
              />
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  onClick={() => void handleCreateTemplate()}
                  disabled={!newTemplateName.trim() || configSaving}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                  style={{ flex: 1 }}
                >
                  创建
                </button>
                <button
                  type="button"
                  onClick={() => { setShowNewTemplate(false); setNewTemplateName(''); }}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ flex: 1 }}
                >
                  取消
                </button>
              </div>
            </div>
          )}

          <hr className="bm-divider" />

          <div>
            <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '8px' }}>
              参数分组目录
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              {CONFIG_GROUPS.map(g => {
                const isOpen = !!expandedGroups[g.key];
                return (
                  <button
                    key={g.key}
                    type="button"
                    onClick={() => toggleGroup(g.key)}
                    className={`bm-menu-item${isOpen ? ' is-selected' : ''}`}
                    style={{ padding: '8px 10px' }}
                  >
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span style={{ flex: 1 }}>{g.label}</span>
                    <span className="bm-tab-count">{countGroupFields(g)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {isConfigModified && (
            <div className="bm-callout bm-callout-warning" style={{ padding: '9px 12px', fontSize: '12px' }}>
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>当前模板有未保存更改</span>
            </div>
          )}
        </aside>

        {/* Right Main Form: 4 Structured 2-Column Groups */}
        <section className="bm-card bm-card-pad">
          <div className="bm-card-header" style={{ marginBottom: '16px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <span>样式参数配置</span>
              </h3>
              <span className="bm-badge bm-badge-primary">{configTemplate}</span>
              {isConfigModified && <span className="bm-badge bm-badge-warning">未保存</span>}
            </div>
            <div className="bm-filter-bar">
              <button
                type="button"
                onClick={handleResetConfig}
                disabled={!isConfigModified}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RotateCcw size={13} />
                <span>重置修改</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSaveConfig()}
                disabled={configSaving || !isConfigModified || isBuiltinTemplate}
                title={
                  isBuiltinTemplate
                    ? '内置标准模板不可直接覆盖，请先点击左侧「复制为自定义模板」另存'
                    : '保存当前模板配置'
                }
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Save size={13} />
                <span>{configSaving ? '保存中...' : '保存配置'}</span>
              </button>
            </div>
          </div>

          {isBuiltinTemplate && (
            <div className="bm-callout bm-callout-warning" style={{ marginBottom: '16px' }}>
              <Info size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                当前选中为内置标准模板，受保护不可直接覆盖保存；如需个性化修改，请点击左侧「复制为自定义模板」或「新建模板」另存为新名称。
              </span>
            </div>
          )}

          {configMessage && (
            <div
              className={`bm-callout ${configMessage.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
              style={{ marginBottom: '16px' }}
            >
              {configMessage.type === 'success' ? (
                <CheckCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              ) : (
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
              )}
              <span>{configMessage.text}</span>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {CONFIG_GROUPS.map(group => {
              const isOpen = !!expandedGroups[group.key];
              return (
                <div
                  key={group.key}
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
                      padding: '12px 16px',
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
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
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
                    <span className="bm-badge bm-badge-neutral">{countGroupFields(group)} 项</span>
                  </button>

                  {isOpen && (
                    <div style={{ padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: '18px' }}>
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
                              gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                              gap: '12px 18px',
                            }}
                          >
                            {section.fields.map(field => renderConfigField(field))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );

  const handleCompareRevisions = async () => {
    if (!revOrigFile || !revNewFile) {
      setRevError('请同时上传原版与修改版两个 .docx 文件');
      patchWorkspaceSnapshot({ revError: '请同时上传原版与修改版两个 .docx 文件' });
      return;
    }
    const seq = ++formatRevSeq;
    const orig = revOrigFile;
    const revised = revNewFile;
    const author = revAuthor.trim() || 'BidMaster-Pro';
    setRevLoading(true);
    setRevError('');
    setRevResult(null);
    patchWorkspaceSnapshot({
      revLoading: true,
      revTaskProgress: null,
      revError: '',
      revResult: null,
      revOrigFileName: orig.name,
      revOrigFileSize: orig.size,
      revNewFileName: revised.name,
      revNewFileSize: revised.size,
      revAuthor: author,
    });
    try {
      const res = await formatApi.compareRevisions(orig, revised, author, { asyncMode: true });
      if (formatRevSeq !== seq) return;
      const body = (res.data || {}) as Record<string, unknown>;
      if (typeof body.task_id === 'string' && body.task_id) {
        const taskId = body.task_id;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'doc_revision',
          status: (body.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.08,
          progress_message: '正在提交双版本修订对比任务...',
          project_id: null,
          meta: { tool: 'revision', filename: `${orig.name} vs ${revised.name}` },
        });
        const initProg: FormatTaskProgress = {
          taskId,
          tool: 'revision',
          progress: 0.08,
          message: '正在加载原版与修改版 Word 文档...',
          elapsedSeconds: 0,
          filename: `${orig.name} vs ${revised.name}`,
        };
        await pollRevisionTask(taskId, initProg);
        return;
      }

      if (body.success === false) {
        const errMsg = String(body.error || '生成修订对比文档失败');
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg, revResult: null });
        if (mountedRef.current) {
          setRevError(errMsg);
          setRevLoading(false);
        }
      } else {
        const payload = unwrapFormatBody(body);
        patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: '', revResult: payload });
        if (mountedRef.current) {
          setRevResult(payload);
          setRevLoading(false);
        }
      }
    } catch (e: unknown) {
      if (formatRevSeq !== seq) return;
      const errMsg = getApiErrorMessage(e, '生成修订对比文档失败');
      patchWorkspaceSnapshot({ revLoading: false, revTaskProgress: null, revError: errMsg });
      if (mountedRef.current) {
        setRevError(errMsg);
        setRevLoading(false);
        setRevTaskProgress(null);
      }
    }
  };

  const renderRevisionTab = () => (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(320px, 430px) minmax(0, 1fr)', gap: '18px', alignItems: 'start' }}>
      <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="bm-card-header" style={{ marginBottom: 0 }}>
          <h3 className="bm-section-title">
            <GitCompareArrows size={16} color="var(--color-primary)" />
            <span>双版本标书修订对比</span>
          </h3>
        </div>
        <p style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', margin: 0, lineHeight: 1.6 }}>
          上传修改前后的两份 .docx 标书，自动逐段比对并生成带 Word「审阅 → 修订」红蓝批注痕迹的对比文档，一眼看清同事改了哪句话。
        </p>

        <div>
          <label className="bm-label">原版标书（Original .docx）</label>
          <div
            onClick={() => {
              if (!revLoading) revOrigInputRef.current?.click();
            }}
            style={{
              border: revOrigFile ? '1.5px solid var(--color-success-border)' : '1.5px dashed var(--color-border-strong)',
              borderRadius: '10px',
              padding: '16px 14px',
              textAlign: 'center',
              cursor: revLoading ? 'not-allowed' : 'pointer',
              opacity: revLoading ? 0.72 : 1,
              background: revOrigFile ? '#f7fdf9' : 'var(--color-surface-subtle)',
            }}
          >
            <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
              {revOrigFile ? revOrigFile.name : '点击选择原版 .docx'}
            </div>
            <div style={{ fontSize: '12px', color: revOrigFile ? 'var(--color-success)' : 'var(--color-text-secondary)', marginTop: '3px' }}>
              {revOrigFile ? `${(revOrigFile.size / 1024).toFixed(1)} KB` : '修改前的基准版本'}
            </div>
          </div>
          <input
            ref={revOrigInputRef}
            type="file"
            accept=".docx"
            disabled={revLoading}
            style={{ display: 'none' }}
            onChange={(e) => {
              try {
                const f = e.target.files?.[0];
                if (!f) return;
                if (!f.name.toLowerCase().endsWith('.docx')) {
                  setRevError('原版标书仅支持 .docx 格式的 Word 文件');
                  patchWorkspaceSnapshot({ revError: '原版标书仅支持 .docx 格式的 Word 文件' });
                  return;
                }
                formatRevSeq += 1;
                cachedFormatFiles.revOrigFile = f;
                setRevOrigFile(f);
                setRevLoading(false);
                setRevError('');
                setRevResult(null);
                patchWorkspaceSnapshot({
                  revOrigFileName: f.name,
                  revOrigFileSize: f.size,
                  revLoading: false,
                  revError: '',
                  revResult: null,
                });
              } finally {
                e.target.value = '';
              }
            }}
          />
        </div>

        <div>
          <label className="bm-label">修改版标书（Revised .docx）</label>
          <div
            onClick={() => {
              if (!revLoading) revNewInputRef.current?.click();
            }}
            style={{
              border: revNewFile ? '1.5px solid var(--color-success-border)' : '1.5px dashed var(--color-border-strong)',
              borderRadius: '10px',
              padding: '16px 14px',
              textAlign: 'center',
              cursor: revLoading ? 'not-allowed' : 'pointer',
              opacity: revLoading ? 0.72 : 1,
              background: revNewFile ? '#f7fdf9' : 'var(--color-surface-subtle)',
            }}
          >
            <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
              {revNewFile ? revNewFile.name : '点击选择修改版 .docx'}
            </div>
            <div style={{ fontSize: '12px', color: revNewFile ? 'var(--color-success)' : 'var(--color-text-secondary)', marginTop: '3px' }}>
              {revNewFile ? `${(revNewFile.size / 1024).toFixed(1)} KB` : '修订后的最新稿件'}
            </div>
          </div>
          <input
            ref={revNewInputRef}
            type="file"
            accept=".docx"
            disabled={revLoading}
            style={{ display: 'none' }}
            onChange={(e) => {
              try {
                const f = e.target.files?.[0];
                if (!f) return;
                if (!f.name.toLowerCase().endsWith('.docx')) {
                  setRevError('修改版标书仅支持 .docx 格式的 Word 文件');
                  patchWorkspaceSnapshot({ revError: '修改版标书仅支持 .docx 格式的 Word 文件' });
                  return;
                }
                formatRevSeq += 1;
                cachedFormatFiles.revNewFile = f;
                setRevNewFile(f);
                setRevLoading(false);
                setRevError('');
                setRevResult(null);
                patchWorkspaceSnapshot({
                  revNewFileName: f.name,
                  revNewFileSize: f.size,
                  revLoading: false,
                  revError: '',
                  revResult: null,
                });
              } finally {
                e.target.value = '';
              }
            }}
          />
        </div>

        <div>
          <label className="bm-label">修订作者标识</label>
          <input
            type="text"
            value={revAuthor}
            onChange={(e) => {
              setRevAuthor(e.target.value);
              patchWorkspaceSnapshot({ revAuthor: e.target.value });
            }}
            placeholder="BidMaster-Pro"
            className="bm-input bm-input-sm"
          />
        </div>

        <button
          type="button"
          onClick={() => void handleCompareRevisions()}
          disabled={revLoading || !revOrigFile || !revNewFile}
          className="bm-btn bm-btn-primary bm-btn-lg"
          style={{ width: '100%' }}
        >
          <GitCompareArrows size={15} />
          <span>{revLoading ? '正在生成修订痕迹文档...' : '生成 Word 修订对比文档'}</span>
        </button>
      </section>

      <section className="bm-card bm-card-pad" style={{ minHeight: '360px' }}>
        <div className="bm-card-header">
          <h3 className="bm-section-title">
            <FileText size={16} color="var(--color-primary)" />
            <span>修订对比结果</span>
          </h3>
        </div>

        {revError && (
          <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{revError}</span>
          </div>
        )}

        {revLoading && (() => {
          const pct = Math.min(100, Math.max(5, Math.round((revTaskProgress?.progress ?? 0.1) * 100)));
          return (
            <div
              style={{
                padding: '16px',
                borderRadius: '10px',
                border: '1px solid var(--color-primary-border)',
                background: '#f8fbff',
                marginBottom: '16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600, fontSize: '13.5px', color: 'var(--color-primary-hover)' }}>
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>{revTaskProgress?.message || '正在后台生成修订对比文档，请稍候...'}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {pct}%
                  </span>
                  {typeof revTaskProgress?.elapsedSeconds === 'number' && revTaskProgress.elapsedSeconds > 0 && (
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                      已耗时 {revTaskProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {revTaskProgress?.taskId && (
                    <button
                      type="button"
                      onClick={() => void handleCancelFormatTask(revTaskProgress.taskId, true)}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{ height: '24px', padding: '0 8px' }}
                    >
                      <X size={12} />
                      <span>取消</span>
                    </button>
                  )}
                </div>
              </div>
              <div
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                style={{
                  width: '100%',
                  height: '7px',
                  borderRadius: '999px',
                  background: 'var(--color-surface-muted)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${pct}%`,
                    height: '100%',
                    borderRadius: '999px',
                    background: 'var(--color-primary)',
                    transition: 'width 240ms ease',
                  }}
                />
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                切换其他标签页不会中断对比任务，完成后将自动保留下载入口与变更统计。
              </div>
            </div>
          );
        })()}

        {!revResult && !revError && !revLoading && (
          <div className="bm-empty" style={{ padding: '56px 24px' }}>
            <GitCompareArrows size={36} color="var(--color-border-strong)" style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-body)', marginBottom: '6px' }}>
              等待上传双版本标书
            </div>
            <div style={{ fontSize: '13px', color: 'var(--color-text-secondary)', maxWidth: '380px', lineHeight: 1.6 }}>
              在左侧分别上传原版与修改版 .docx 文档，系统将精准定位新增、删除与字符级修改段落并生成可直接用 Word 审阅接受/拒绝的修订痕迹文件。
            </div>
          </div>
        )}

        {revResult && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
                <CheckCircle size={17} />
                <span>修订对比文档已生成，可在 Microsoft Word / WPS「审阅」面板逐条接受或拒绝</span>
              </div>
              {revResult.output_path ? (
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await formatApi.downloadFile(String(revResult.output_path));
                      const blob = new Blob([res.data as unknown as BlobPart], {
                        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                      });
                      const url = URL.createObjectURL(blob);
                      const link = document.createElement('a');
                      link.href = url;
                      link.download = String(revResult.file_name || 'revision_compare.docx');
                      link.click();
                      setTimeout(() => URL.revokeObjectURL(url), 3000);
                    } catch {
                      setRevError('下载失败：文件不存在或已过期');
                    }
                  }}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  <Download size={14} />
                  <span>下载修订痕迹文档 (.docx)</span>
                </button>
              ) : null}
            </div>

            <div className="bm-kpi-grid">
              <div className="bm-kpi-card bm-kpi-accent-success">
                <span className="bm-kpi-label">新增段落</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-success)' }}>
                  {Number(revResult.added_count || 0)}
                </div>
                <span className="bm-kpi-meta">Word 审阅标为新增</span>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-danger">
                <span className="bm-kpi-label">删除段落</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-danger)' }}>
                  {Number(revResult.deleted_count || 0)}
                </div>
                <span className="bm-kpi-meta">Word 审阅标为删除</span>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-warning">
                <span className="bm-kpi-label">修改段落</span>
                <div className="bm-kpi-value" style={{ color: 'var(--color-warning)' }}>
                  {Number(revResult.modified_count || 0)}
                </div>
                <span className="bm-kpi-meta">字符级增删对比</span>
              </div>
              <div className="bm-kpi-card bm-kpi-accent-primary">
                <span className="bm-kpi-label">总变更处</span>
                <div className="bm-kpi-value">{Number(revResult.total_changes || 0)}</div>
                <span className="bm-kpi-meta">
                  原 {Number(revResult.original_paragraphs || 0)} 段 → 新 {Number(revResult.revised_paragraphs || 0)} 段
                </span>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );

  const topTabs: Array<{ key: PageTab; label: string; tip: string; icon: React.ReactNode }> = [
    {
      key: 'format',
      label: '一键排版',
      tip: '上传写好的 .docx 标书，自动套用公文/暗标模板统一字体、行距、缩进与表格样式并下载。',
      icon: <Wand2 size={14} />,
    },
    {
      key: 'check',
      label: '格式检查',
      tip: '不直接改动原文件，先帮您扫描页边距、字号、行距哪些地方不符合模板或暗标规定。',
      icon: <CheckCircle size={14} />,
    },
    {
      key: 'diff',
      label: '前后对比',
      tip: '预览一份文档在执行自动排版前与排版后的版式调整统计明细。',
      icon: <Eye size={14} />,
    },
    {
      key: 'revision',
      label: '双版本修订对比',
      tip: '同时传初稿和定稿两份 Word，生成带 Word 审阅修订红蓝标记的对比文件，方便领导复核改动点。',
      icon: <GitCompareArrows size={14} />,
    },
    {
      key: 'config',
      label: '样式模板配置',
      tip: '自定义或新建排版模板（如按招标书指定宋体小四、1.5 倍行距、特定页眉页脚保存为专属模板）。',
      icon: <Settings size={14} />,
    },
  ];

  return (
    <div className="bm-page">
      {/* 统一独立工具页头 */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h2 className="bm-page-title">Word 排版与样式模板</h2>
            <span className="bm-badge bm-badge-neutral">独立工具</span>
          </div>
          <p className="bm-page-subtitle">
            针对外部 .docx 文档执行一键规范排版、格式合规检查、前后差异对比与全站样式模板管理
          </p>
        </div>
        <div className="bm-page-header-actions" style={{ flexWrap: 'wrap' }}>
          <span
            className={`bm-badge ${currentProject ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
            style={{ maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis' }}
            title={currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
          >
            {currentProject ? `当前项目：${currentProject.name}` : '未选择项目'}
          </span>
          <Tooltip
            title="去导出站内项目标书"
            content={
              exportStepAccess.unlocked
                ? '本页用于给线下已有的 .docx 文件调格式；若要导出软件内生成的投标章节，点此前往第 3 步「标书导出」。'
                : exportStepAccess.disabledReason
            }
          >
            <button
              type="button"
              disabled={!exportStepAccess.unlocked}
              onClick={() => {
                if (exportStepAccess.unlocked) navigate('/export');
              }}
              className="bm-btn bm-btn-secondary"
              style={{ cursor: exportStepAccess.unlocked ? 'pointer' : 'not-allowed' }}
            >
              <span>去导出站内项目标书</span>
              {exportStepAccess.unlocked ? <ArrowRight size={14} /> : <Lock size={13} />}
            </button>
          </Tooltip>
        </div>
      </div>

      {/* 顶部步骤指引 */}
      <PageHelpGuide id="format-help-guide" moduleKey="format" />

      <div className="bm-toolbar">
        <div className="bm-segmented" role="tablist" aria-label="Word 排版功能切换">
          {topTabs.map(tab => (
            <Tooltip key={tab.key} title={tab.label} content={tab.tip}>
              <button
                type="button"
                role="tab"
                aria-selected={pageTab === tab.key}
                onClick={() => handleSelectTab(tab.key)}
                className={`bm-segmented-item${pageTab === tab.key ? ' is-active' : ''}`}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            </Tooltip>
          ))}
        </div>
      </div>

      {pageTab === 'config'
        ? renderConfigTab()
        : pageTab === 'revision'
          ? renderRevisionTab()
          : renderDocumentWorkspace()}
    </div>
  );
}
