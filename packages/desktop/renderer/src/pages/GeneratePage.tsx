import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  PenTool,
  ListTree,
  FileText,
  AlertTriangle,
  Play,
  Square,
  ChevronRight,
  ChevronDown,
  GripVertical,
  Plus,
  Trash2,
  Edit3,
  Check,
  X,
  ImageIcon,
  Copy,
  CheckCircle2,
  Info,
  ArrowRight,
  ArrowLeft,
  Settings,
  Sparkles,
  Save,
  RefreshCw,
  BookOpen,
  Eye,
  Layers,
  Target,
  History,
  RotateCcw,
  Wand2,
  Workflow,
  Lock,
  ArrowUp,
  ArrowDown,
  CornerDownRight,
  CornerUpLeft,
  Move,
  SlidersHorizontal,
  Building2,
  Stamp,
  Table2,
  MoreHorizontal,
} from 'lucide-react';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
  type ScreenReaderInstructions,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
  sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import api, {
  generateApi,
  aiImageApi,
  tasksApi,
  getApiErrorMessage,
  isLlmConfigErrorMessage,
  parseInlineRichTokens,
  matchStandaloneCertLine,
  matchStandaloneShareholdersTableLine,
  insertSnippetAtCursor,
  buildKnowledgeJumpRoute,
  COMPANY_QUICK_INSERT_ITEMS,
  CERT_QUICK_INSERT_ITEMS,
  type BackgroundTaskResponse,
  type TaskSummaryInfo,
  type ProjectWorkflow,
  type OutlineNode,
  type OutlineCoverageSummary,
  type GateInfo,
  type ChapterInfo,
  type ChapterHints,
  type RevisionHistoryItem,
  type ChapterVersionItem,
  type ChapterExpandData,
  type AiImageProviderItem,
  type AiImageActiveBinding,
} from '../services/api';
import {
  computeScoreCoverageViewMetrics,
  formatCoverageRowScore,
  formatSavedCoverageTime,
  isSavedScoreCoverageStale,
  resolveChapterTopGenerateAction,
} from '../utils/tenderStructure';
import { buildParagraphDiff } from '../utils/textDiff';
import { useAppStore } from '../stores/appStore';
import { useAssistantContextStore } from '../stores/assistantContextStore';
import { serializeOutlineNodesForAssistant } from '../components/company/companyHelpers';
import { useTaskStore } from '../stores/taskStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useResponsive } from '../hooks/useResponsive';
import { useCanHover } from '../hooks/useCanHover';
import { hasPermission } from '../utils/permissions';
import {
  MAX_OUTLINE_LEVEL,
  buildChapterSubtreeSelectorItems,
  canDemoteOutlineNode,
  canMoveOutlineNode,
  canPromoteOutlineNode,
  demoteOutlineNode,
  findNodeLocation,
  flattenOutlineTree,
  moveOutlineNode,
  parseChapterSubsections,
  promoteOutlineNode,
  resolveDragDropIntent,
  type ChapterSubtreeSelectorItem,
  type FlatOutlineItem,
  type OutlineDropIntent,
  type OutlineMovePosition,
  type ParsedSubsectionItem,
} from '../utils/outlineAndSubsection';
import StepHeader from '../components/common/StepHeader';
import Tooltip from '../components/common/Tooltip';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import PageContainer from '@/components/common/PageContainer';
import { Textarea } from '@/components/ui/textarea';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { toneTextStrong, type Tone } from '@/lib/tone';
import { Alert, AlertAction, AlertClose, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Tabs, TabsCount, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Card, CardContent } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  SELECT_EMPTY_VALUE,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from '@/components/ui/select';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

// 快捷插入菜单里的企业字段 / 证照条目
const PLACEHOLDER_ITEM_CLASS =
  'h-auto w-full rounded-sm border px-2.5 py-1.5 text-left font-normal whitespace-normal max-md:min-h-9 pointer-coarse:min-h-9';

// 章节工作台二级工具条上的展开 / 收起按钮：下划线页签外观，展开时（aria-expanded）高亮
const TOOL_TOGGLE_CLASS = cn(
  'relative h-auto gap-1.5 rounded-none p-2.5 leading-tight font-medium text-muted-foreground',
  'hover:not-disabled:bg-transparent hover:not-disabled:text-foreground focus-visible:rounded-sm focus-visible:-outline-offset-2',
  'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t-xs after:bg-transparent after:transition-colors',
  'aria-expanded:font-semibold aria-expanded:text-primary aria-expanded:after:bg-primary hover:not-disabled:aria-expanded:text-primary',
);

const STRUCTURE_TEMPLATES = [
  {
    key: 'bid_letter',
    label: '投标函与声明',
    desc: '常用法定函件框架',
    examples: '含：投标函、法定代表人身份证明、授权委托书、投标承诺书等',
  },
  {
    key: 'qualification',
    label: '资格审查材料',
    desc: '资质与业绩证明框架',
    examples: '含：营业执照、企业资质证书、财务状况、同类项目业绩、核心团队等',
  },
  {
    key: 'technical',
    label: '技术方案标',
    desc: '核心技术与实施框架',
    examples: '含：需求理解、总体架构方案、详细实施计划、质量安全与验收保障等',
  },
  {
    key: 'commercial',
    label: '商务报价标',
    desc: '报价与商务响应框架',
    examples: '含：开标一览表、分项报价明细、商务条款偏离响应表等',
  },
  {
    key: 'service',
    label: '售后服务方案',
    desc: '质保与运维保障框架',
    examples: '含：质保承诺、故障响应时效、客户培训计划、应急备品备件方案等',
  },
  {
    key: 'military',
    label: '部队采购标书（三册）',
    desc: '资格文件 / 商务技术文件 / 价格文件三部分制式',
    examples: '含：资格文件、商务技术文件、价格文件三册标准结构，导出页支持按分册拆分为独立 Word',
  },
];

const GEN_MODE_SHORT_LABELS: Record<string, string> = {
  A: '知识库+目录',
  B: '仅用知识库',
  C: '按招标要求',
  D: '自由扩充',
};

const PIPELINE_STAGE_CN_LABELS: Record<string, string> = {
  interpret: '招标解读',
  outline: '生成标书目录',
  content: '编写全书正文',
  check: '标书合规自检',
  format: '套用模板排版',
  final_check: '终审复核',
  export: '生成导出文件',
};

const PIPELINE_GATE_CN_LABELS: Record<string, string> = {
  interpret_review: '招标解读确认',
  outline_review: '标书目录确认',
  content_review: '章节正文确认',
  check_review: '合规自检确认',
  format_review: '版式排版确认',
  final_review: '终审结果确认',
};

function getPipelineStageLabel(stage?: string | null): string {
  if (!stage) return '';
  return PIPELINE_STAGE_CN_LABELS[stage] || stage;
}

function getPipelineGateLabel(gate?: string | null, fallbackLabel?: string | null): string {
  if (gate && PIPELINE_GATE_CN_LABELS[gate]) {
    return PIPELINE_GATE_CN_LABELS[gate];
  }
  const cleanedFallback = (fallbackLabel || '').replace(/^\d+\.\s*/, '').trim();
  return cleanedFallback || gate || '阶段审核';
}

type ChapterExpandMode = 'expand' | 'polish' | 'condense' | 'quantify' | 'rewrite';

interface ChapterRewriteDiff {
  chapterId: string;
  original: string;
  revised: string;
  backupVersionId?: string | null;
  scope: 'chapter' | 'subsections' | 'single_subsection';
  subNodeId?: string;
  label: string;
  instruction?: string;
}

const QUICK_REVISION_CHIPS: Array<{ label: string; text: string }> = [
  {
    label: '扩写充实',
    text: '扩写充实技术实现细节、执行步骤与佐证要点，使内容更加详实有力',
  },
  {
    label: '专业润色',
    text: '专业润色语言表达，消除空洞套话，提升标书专业度与说服力',
  },
  {
    label: '精简去水',
    text: '精简冗余套话与重复表述，保留核心参数、量化指标与实质性承诺',
  },
  {
    label: '量化指标',
    text: '补充可量化指标、响应时效、标准号与明确责任承诺（缺真实数据标【待补】）',
  },
  {
    label: '强化评分细则逐点响应',
    text: '强化评分细则逐点响应',
  },
  {
    label: '增加 ★/▲ 参数点对点响应表',
    text: '增加 ★/▲ 参数点对点响应表',
  },
  {
    label: '补充具体实施步骤与里程碑',
    text: '补充具体实施步骤与里程碑',
  },
];

const QUICK_OUTLINE_REVISION_CHIPS = [
  '精简三级子目录层级，保持结构紧凑清晰',
  '突出核心技术方案与项目实施亮点章节',
  '增加应急保障与驻场服务方案章节',
  '强化售后服务、质保承诺与培训体系章节',
  '合并重复章节，重点突出高分评分项对应章节',
  '细化进度计划、里程碑与验收管理子节',
];

function serializeOutlineForRewrite(nodes: OutlineNode[]): Array<Record<string, unknown>> {
  return nodes.map((node) => {
    const item: Record<string, unknown> = {
      id: node.id,
      title: node.title,
      level: node.level,
      children: Array.isArray(node.children) ? serializeOutlineForRewrite(node.children) : [],
    };
    if (node.chapter_type) item.chapter_type = node.chapter_type;
    if (node.is_volume) item.is_volume = true;
    if (node.format_locked) item.format_locked = true;
    if (Array.isArray(node.score_mapping) && node.score_mapping.length > 0) {
      item.score_mapping = node.score_mapping;
    }
    if (Array.isArray(node.req_mapping) && node.req_mapping.length > 0) {
      item.req_mapping = node.req_mapping;
    }
    if (typeof node.target_words === 'number') item.target_words = node.target_words;
    if (typeof node.page_target === 'number') item.page_target = node.page_target;
    if (typeof (node as OutlineNode & { description?: string }).description === 'string') {
      item.description = (node as OutlineNode & { description?: string }).description;
    }
    return item;
  });
}

interface OutlineVersionItem {
  version_id: string;
  tree: { chapters?: OutlineNode[] };
  mode?: string;
  score_mapping?: Record<string, unknown>;
  source: string;
  note?: string;
  chapters_count: number;
  chapter_titles?: string[];
  created_at?: string;
}

interface ChapterSubsectionSummary {
  sub_node_id: string;
  title: string;
  level: number;
  parent_id?: string | null;
  parent_title?: string | null;
  word_count: number;
  has_content: boolean;
  matched?: boolean;
}

type ChapterWithSubsections = ChapterInfo & {
  node_id?: string;
  subsections?: ChapterSubsectionSummary[];
};

function getOutlineVersionSourceMeta(source: string): { label: string; tone: Tone } {
  switch (source) {
    case 'ai_rewrite':
      return { label: 'AI 按意见修改前', tone: 'primary' };
    case 'ai_generate':
      return { label: 'AI 重新生成前', tone: 'neutral' };
    case 'manual_save':
      return { label: '手动保存前', tone: 'warning' };
    case 'template':
      return { label: '套用模板前', tone: 'neutral' };
    case 'restore_backup':
      return { label: '回退前自动备份', tone: 'success' };
    default:
      return { label: source || '历史快照', tone: 'neutral' };
  }
}

function extractOutlineChapterCount(result: unknown): number {
  if (!result || typeof result !== 'object') return 0;
  const obj = result as Record<string, unknown>;
  const dataObj =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;
  const outlineObj = dataObj.outline ?? dataObj;
  if (Array.isArray(outlineObj)) return outlineObj.length;
  if (outlineObj && typeof outlineObj === 'object') {
    const chs =
      (outlineObj as Record<string, unknown>).chapters ??
      (outlineObj as Record<string, unknown>).sections;
    if (Array.isArray(chs)) return chs.length;
  }
  return 0;
}

const PIPELINE_NEXT_STAGE: Record<string, string> = {
  interpret: 'outline',
  outline: 'content',
  content: 'check',
  check: 'format',
  format: 'final_check',
  final_check: 'export',
};

const PIPELINE_STAGE_GATE: Record<string, string> = {
  interpret: 'interpret_review',
  outline: 'outline_review',
  content: 'content_review',
  check: 'check_review',
  format: 'format_review',
  final_check: 'final_review',
};

const AI_ILLUSTRATION_PREFS_KEY = 'bidmaster_ai_illustration_prefs';
const EMPTY_TARGET_SUB_NODE_SET = new Set<string>();

// 页面统一确认弹窗承载的待确认动作
type PendingConfirmAction =
  | { type: 'generate_outline'; feedback?: string }
  | { type: 'save_outline'; nodes: OutlineNode[] }
  | { type: 'replace_structure'; structureType: string; tplLabel: string; nodes: OutlineNode[] }
  | { type: 'replace_structure_async'; structureType: string; tplLabel: string }
  | { type: 'switch_section'; targetSection: 'outline' | 'generate' }
  | { type: 'switch_chapter'; chapterId: string; targetSubNodeIds?: string[] }
  | { type: 'switch_subsection'; chapterId: string; subNodeId: string | null }
  | { type: 'batch_force_regenerate' }
  | { type: 'restore_version'; versionId: string }
  | { type: 'restore_outline_version'; versionId: string }
  | { type: 'apply_refine' }
  | { type: 'leave_page'; to: string }
  | { type: 'clear_suggestions' }
  | { type: 'discard_outline' }
  | { type: 'reload_outline' }
  | { type: 'reset_review' }
  | { type: 'regenerate_chapter_fresh'; chapterId: string }
  | { type: 'regenerate_subsection_fresh'; chapterId: string; subNodeId: string };

function getConfirmDialogCopy(action: PendingConfirmAction | null): {
  title: string;
  cancelLabel: string;
  confirmLabel: string;
} {
  switch (action?.type) {
    case 'save_outline':
      return { title: '确认保存目录并删除章节', cancelLabel: '取消', confirmLabel: '确认删除并保存目录' };
    case 'replace_structure':
    case 'replace_structure_async':
      return { title: '覆盖目录确认', cancelLabel: '取消', confirmLabel: '确认覆盖并替换目录' };
    case 'switch_section':
      return { title: '目录有未保存修改', cancelLabel: '留在目录页', confirmLabel: '继续切换' };
    case 'switch_chapter':
      return { title: '当前章节有未保存修改', cancelLabel: '留在本章', confirmLabel: '放弃修改并切换' };
    case 'switch_subsection':
      return { title: '当前编辑内容有未保存修改', cancelLabel: '留在当前位置', confirmLabel: '放弃修改并切换' };
    case 'batch_force_regenerate':
      return { title: '确认批量重新生成全部章节', cancelLabel: '取消', confirmLabel: '确认重新生成全部章节' };
    case 'restore_version':
      return { title: '当前章节有未保存修改', cancelLabel: '留在本章', confirmLabel: '放弃修改并回退' };
    case 'restore_outline_version':
      return { title: '当前目录有未保存修改', cancelLabel: '留在当前目录', confirmLabel: '放弃修改并回退版本' };
    case 'apply_refine':
      return { title: '当前章节有未保存修改', cancelLabel: '取消', confirmLabel: '覆盖并应用精修' };
    case 'leave_page':
      return { title: '有未保存的修改', cancelLabel: '留在本页', confirmLabel: '放弃修改并离开' };
    case 'clear_suggestions':
      return { title: '清空历史修改建议', cancelLabel: '取消', confirmLabel: '确认清空' };
    case 'discard_outline':
      return { title: '放弃目录修改', cancelLabel: '取消', confirmLabel: '放弃修改' };
    case 'reload_outline':
      return { title: '重新加载已存目录', cancelLabel: '取消', confirmLabel: '放弃修改并重新加载' };
    case 'reset_review':
      return { title: '重置审核', cancelLabel: '取消', confirmLabel: '确认重置' };
    case 'regenerate_chapter_fresh':
      return { title: '确认从零重新生成本章', cancelLabel: '取消', confirmLabel: '确认从零重新生成' };
    case 'regenerate_subsection_fresh':
      return { title: '确认从零重新生成本小节', cancelLabel: '取消', confirmLabel: '确认从零重新生成' };
    case 'generate_outline':
      if (action.feedback) {
        return { title: '重新生成目录确认', cancelLabel: '取消', confirmLabel: '确认重新生成' };
      }
      return { title: '覆盖目录确认', cancelLabel: '取消', confirmLabel: '确认覆盖并重新生成' };
    default:
      return { title: '覆盖目录确认', cancelLabel: '取消', confirmLabel: '确认覆盖并重新生成' };
  }
}

interface BatchActiveChapterItem {
  chapter_id: string;
  title: string;
  chars: number;
  phase: 'content' | 'illustration' | string;
  subProgress?: string;
}

function extractSubProgressLabel(obj: Record<string, unknown>): string | undefined {
  const direct = String(obj.sub_progress || obj.progress_message || '').trim();
  if (direct) return direct;
  const subIdx = Number(obj.subsection_index ?? obj.sub_index ?? 0);
  const subTotal = Number(obj.subsection_total ?? obj.sub_total ?? 0);
  const subTitle = String(obj.current_subsection || obj.subsection_title || '').trim();
  if (subTotal > 0 && subIdx > 0) {
    return subTitle ? `子节 ${subIdx}/${subTotal} · ${subTitle}` : `子节 ${subIdx}/${subTotal}`;
  }
  return subTitle || undefined;
}

function extractBatchActiveChapters(meta?: Record<string, unknown> | null): BatchActiveChapterItem[] {
  if (!meta || typeof meta !== 'object') return [];
  const rawList = meta.active_chapters;
  if (Array.isArray(rawList)) {
    const items: BatchActiveChapterItem[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const cid = String(obj.chapter_id || '').trim();
      if (!cid) continue;
      items.push({
        chapter_id: cid,
        title: String(obj.title || ''),
        chars: Math.max(0, Number(obj.chars || 0)),
        phase: String(obj.phase || 'content'),
        subProgress: extractSubProgressLabel(obj),
      });
    }
    return items;
  }
  const fallbackId = meta.current_chapter_id ? String(meta.current_chapter_id).trim() : '';
  if (fallbackId) {
    return [
      {
        chapter_id: fallbackId,
        title: String(meta.current_chapter_title || ''),
        chars: 0,
        phase: 'content',
        subProgress: extractSubProgressLabel(meta),
      },
    ];
  }
  return [];
}

interface AiIllustrationPrefs {
  enableIllustration?: boolean;
  provider?: string;
  imageSize?: string;
  removeWatermark?: boolean;
}

function readAiIllustrationPrefs(): AiIllustrationPrefs {
  try {
    const raw = window.localStorage.getItem(AI_ILLUSTRATION_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as AiIllustrationPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAiIllustrationPrefs(prefs: AiIllustrationPrefs): void {
  try {
    window.localStorage.setItem(AI_ILLUSTRATION_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 忽略受限环境 localStorage 异常
  }
}

function isChapterCompleted(status?: string): boolean {
  return status === 'generated' || status === 'done';
}

function formatLostChaptersList(lost: ChapterInfo[]): string {
  const preview = lost
    .slice(0, 6)
    .map(
      (c) =>
        `· ${c.title}（${c.status === 'partial' ? '草稿' : '已生成'}，约 ${(c.word_count || 0).toLocaleString()} 字）`,
    )
    .join('\n');
  return lost.length > 6 ? `${preview}\n· 等共 ${lost.length} 个章节` : preview;
}

function formatSnapshotTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.replace('T', ' ').slice(0, 19);
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function getVersionSourceMeta(source: string): { label: string; tone: Tone } {
  switch (source) {
    case 'ai_rewrite':
      return { label: '按建议重写前备份', tone: 'primary' };
    case 'ai_generate':
      return { label: '重新生成前备份', tone: 'neutral' };
    case 'manual_edit':
      return { label: '手动修改前版本', tone: 'warning' };
    case 'rollback_backup':
      return { label: '回退前自动备份', tone: 'success' };
    default:
      return { label: source || '历史快照', tone: 'neutral' };
  }
}

function reorderOutlineSiblings(
  nodes: OutlineNode[],
  activeId: string,
  overId: string,
): OutlineNode[] | null {
  if (!activeId || !overId || activeId === overId) return null;
  const oldIndex = nodes.findIndex((n) => n.id === activeId);
  const newIndex = nodes.findIndex((n) => n.id === overId);
  if (oldIndex !== -1 && newIndex !== -1) {
    return arrayMove(nodes, oldIndex, newIndex);
  }
  let changed = false;
  const next = nodes.map((node) => {
    if (!node.children || node.children.length === 0) return node;
    const updatedChildren = reorderOutlineSiblings(node.children, activeId, overId);
    if (updatedChildren) {
      changed = true;
      return { ...node, children: updatedChildren };
    }
    return node;
  });
  return changed ? next : null;
}

function moveOutlineNodeByOffset(
  nodes: OutlineNode[],
  nodeId: string,
  offset: -1 | 1,
): OutlineNode[] | null {
  const idx = nodes.findIndex((n) => n.id === nodeId);
  if (idx !== -1) {
    const targetIdx = idx + offset;
    if (targetIdx < 0 || targetIdx >= nodes.length) return null;
    return arrayMove(nodes, idx, targetIdx);
  }
  let changed = false;
  const next = nodes.map((node) => {
    if (!node.children || node.children.length === 0) return node;
    const updatedChildren = moveOutlineNodeByOffset(node.children, nodeId, offset);
    if (updatedChildren) {
      changed = true;
      return { ...node, children: updatedChildren };
    }
    return node;
  });
  return changed ? next : null;
}

function SortableOutlineItemWrapper({
  id,
  disabled,
  dropIndicator,
  indentDepth = 0,
  children,
}: {
  id: string;
  disabled?: boolean;
  dropIndicator?: OutlineMovePosition | null;
  indentDepth?: number;
  children: (dragHandleProps: {
    attributes: ReturnType<typeof useSortable>['attributes'];
    listeners: ReturnType<typeof useSortable>['listeners'];
    isDragging: boolean;
  }) => React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });

  // 拖拽位移与过渡由 dnd-kit 在运行时给出
  const style: React.CSSProperties = {
    transform: transform
      ? `translate3d(${Math.round(transform.x)}px, ${Math.round(transform.y)}px, 0)`
      : undefined,
    transition,
    paddingLeft: indentDepth > 0 ? `${indentDepth * 20}px` : undefined,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        'relative',
        isDragging && 'z-sticky opacity-55',
        dropIndicator === 'inside' && 'rounded-sm ring-2 ring-primary bg-primary-soft/40',
      )}
    >
      {dropIndicator === 'before' && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-2 left-2 z-10 h-0.5 rounded-full bg-primary"
        />
      )}
      {children({ attributes, listeners, isDragging })}
      {dropIndicator === 'after' && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-2 bottom-0 left-2 z-10 h-0.5 rounded-full bg-primary"
        />
      )}
    </div>
  );
}

const STANDALONE_FIG_RE = /^[\[【]插图(?:位置)?[：:\s]*([^\]】]*)[\]】]$/;
const INLINE_FIG_RE = /[\[【]插图(?:位置)?[：:\s]*([^\]】]+)[\]】]/;
const ANY_FIG_PLACEHOLDER_RE = /[\[【]插图(?:位置)?(?:[：:\s][^\]】]*)?[\]】]/;

export type GenerateToolDrawer =
  | 'none'
  | 'hints'
  | 'supplement'
  | 'revision'
  | 'expand'
  | 'illustration'
  | 'versions';

export interface ChapterIllustrationVersionItem {
  version_id: string;
  prompt: string;
  created_at: string;
  data_url: string;
  is_current?: boolean;
}

export function hasIllustrationPlaceholder(content: string): boolean {
  if (!content) return false;
  return ANY_FIG_PLACEHOLDER_RE.test(content);
}

export function resolvePreviewIllustrationUrl(
  content: string,
  illustrationUrl: string,
  isSubsectionMode: boolean,
): string {
  if (!illustrationUrl) return '';
  if (!isSubsectionMode) return illustrationUrl;
  return hasIllustrationPlaceholder(content) ? illustrationUrl : '';
}

export function normalizeGenerateChapterTitle(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/[《》「」【】\[\]()（）]/g, ' ')
    .replace(/第\s*\d+\s*页|p\.?\s*\d+/gi, ' ')
    .replace(/^第[一二三四五六七八九十百零\d]+[章节篇部分条]\s*/i, '')
    .replace(/^(?:\d+(?:\.\d+)*|[一二三四五六七八九十百零]+)[、.．:：\s-]+/, '')
    .replace(/[\s·•\-—_:：,，。；;]+/g, '')
    .toLowerCase();
}

export function matchChapterForJump<
  T extends {
    id: string;
    title: string;
    subsections?: Array<{ sub_node_id: string; title: string }>;
  },
>(
  chapters: T[],
  query: {
    chapterId?: string;
    chapterTitle?: string;
    subNodeId?: string;
  },
): { chapter: T | null; subNodeId: string | null } {
  const reqId = String(query.chapterId || '').trim();
  const reqTitle = String(query.chapterTitle || '').trim();
  const reqSubId = String(query.subNodeId || '').trim();

  if (reqId) {
    const exactById = chapters.find((c) => c.id === reqId) || null;
    if (exactById) {
      return { chapter: exactById, subNodeId: reqSubId || null };
    }
  }

  if (reqSubId) {
    for (const ch of chapters) {
      if (Array.isArray(ch.subsections) && ch.subsections.some((s) => s.sub_node_id === reqSubId)) {
        return { chapter: ch, subNodeId: reqSubId };
      }
    }
  }

  if (!reqTitle || chapters.length === 0) {
    return { chapter: null, subNodeId: reqSubId || null };
  }

  const reqLower = reqTitle.toLowerCase();
  const reqNorm = normalizeGenerateChapterTitle(reqTitle);
  const segs = [reqTitle, ...reqTitle.split(/[·/→>—\-｜|、；;，,]/).map((s) => s.trim()).filter(Boolean)];

  let bestScore = 0;
  let bestChapter: T | null = null;
  let bestSubId: string | null = reqSubId || null;

  const scoreTitle = (candRaw: string, targetTitle: string, isSub: boolean): number => {
    const cLow = candRaw.trim().toLowerCase();
    const tLow = targetTitle.trim().toLowerCase();
    if (!cLow || !tLow) return 0;
    const subBonus = isSub ? 4 : 0;
    if (cLow === tLow) return 120 + subBonus;
    const cNorm = normalizeGenerateChapterTitle(candRaw);
    const tNorm = normalizeGenerateChapterTitle(targetTitle);
    if (!cNorm || !tNorm) return 0;
    if (cNorm === tNorm) return 105 + subBonus;
    if (tNorm.length >= 2 && cNorm.includes(tNorm)) return 80 + Math.min(20, tNorm.length * 2) + subBonus;
    if (cNorm.length >= 2 && tNorm.includes(cNorm)) return 70 + Math.min(20, cNorm.length * 2) + subBonus;
    const tokens = candRaw
      .split(/[\s、,，。；;：:()（）【】《》「」\-—/·]+/)
      .map((t) => normalizeGenerateChapterTitle(t))
      .filter((t) => t.length >= 2);
    let overlap = 0;
    for (const tok of tokens) {
      if (tNorm.includes(tok)) overlap += Math.min(12, tok.length * 3);
    }
    return overlap >= 6 ? 40 + Math.min(35, overlap) + subBonus : 0;
  };

  for (const ch of chapters) {
    if (ch.title.trim().toLowerCase() === reqLower || (reqNorm && normalizeGenerateChapterTitle(ch.title) === reqNorm)) {
      return { chapter: ch, subNodeId: reqSubId || null };
    }
  }

  for (const seg of segs) {
    for (const ch of chapters) {
      const chScore = scoreTitle(seg, ch.title, false);
      if (chScore > bestScore) {
        bestScore = chScore;
        bestChapter = ch;
        bestSubId = reqSubId || null;
      }
      if (Array.isArray(ch.subsections)) {
        for (const sub of ch.subsections) {
          const subScore = scoreTitle(seg, sub.title, true);
          if (subScore > bestScore) {
            bestScore = subScore;
            bestChapter = ch;
            bestSubId = reqSubId || sub.sub_node_id;
          }
        }
      }
    }
  }

  return bestScore >= 46 && bestChapter
    ? { chapter: bestChapter, subNodeId: bestSubId }
    : { chapter: null, subNodeId: reqSubId || null };
}

export function computeTextareaHighlightScrollTop(
  content: string,
  matchIndex: number,
  metrics: {
    lineHeightPx: number;
    clientHeightPx: number;
    paddingTopPx?: number;
    scrollHeightPx?: number;
    charsPerLine?: number;
  },
): number {
  const safeIdx = Math.max(0, Math.min(content.length, Math.floor(matchIndex)));
  const prefix = content.slice(0, safeIdx);
  const logicalLines = prefix.split('\n');
  const charsPerLine =
    typeof metrics.charsPerLine === 'number' && metrics.charsPerLine > 0
      ? Math.floor(metrics.charsPerLine)
      : 0;
  let visualLineIndex = 0;
  if (charsPerLine > 0) {
    for (let i = 0; i < logicalLines.length - 1; i++) {
      visualLineIndex += Math.max(1, Math.ceil(Math.max(1, logicalLines[i].length) / charsPerLine));
    }
    const lastLineLen = logicalLines[logicalLines.length - 1]?.length || 0;
    visualLineIndex += Math.floor(lastLineLen / charsPerLine);
  } else {
    visualLineIndex = Math.max(0, logicalLines.length - 1);
  }
  const lineHeight = Math.max(12, Number(metrics.lineHeightPx) || 24);
  const clientHeight = Math.max(80, Number(metrics.clientHeightPx) || 400);
  const paddingTop = Math.max(0, Number(metrics.paddingTopPx) || 0);
  const targetY = paddingTop + visualLineIndex * lineHeight;
  let scrollTop = Math.max(0, Math.round(targetY - clientHeight / 3));
  if (
    typeof metrics.scrollHeightPx === 'number' &&
    Number.isFinite(metrics.scrollHeightPx) &&
    metrics.scrollHeightPx > clientHeight
  ) {
    scrollTop = Math.min(scrollTop, Math.max(0, Math.round(metrics.scrollHeightPx - clientHeight)));
  }
  return scrollTop;
}

export function resolveToolDrawerAfterChapterSwitch(
  currentDrawer: GenerateToolDrawer,
  options: {
    pendingJumpDrawer?: 'supplement' | 'revision' | null;
    hasCompletedExpand?: boolean;
  },
): GenerateToolDrawer {
  if (options.pendingJumpDrawer === 'supplement' || options.pendingJumpDrawer === 'revision') {
    return options.pendingJumpDrawer;
  }
  return currentDrawer === 'expand' && options.hasCompletedExpand ? 'expand' : 'none';
}

export function shouldApplySubsectionGenToEditor(
  reqChapterId: string,
  reqSubId: string,
  currentChapterId: string,
  currentSubId: string | null,
): boolean {
  return Boolean(reqChapterId && reqSubId && currentChapterId === reqChapterId && currentSubId === reqSubId);
}
const SUB_HEADING_PREVIEW_RE =
  /^(?:[一二三四五六七八九十]+[、.．]\s*\S|（[一二三四五六七八九十]+）\s*\S|\d+(?:\.\d+)*[.．、\s]+\S|#{1,4}\s+\S)/;

function renderInlineRichText(text: string): React.ReactNode {
  const tokens = parseInlineRichTokens(text);
  return tokens.map((token, idx) => {
    if (token.type === 'bold') {
      return (
        <strong className="font-semibold text-foreground" key={idx}>
          {token.text}
        </strong>
      );
    }
    if (token.type === 'todo') {
      return (
        <span
          className="rounded-xs border border-warning-border bg-warning-soft px-1 py-0 font-medium text-warning-strong"
          key={idx}
          // 相对所在段落 / 表格字号缩小，刻度类无法表达
          style={{ fontSize: '0.92em' }}
        >
          {token.raw}
        </span>
      );
    }
    if (token.type === 'company_placeholder') {
      const isSensitive = token.sensitive;
      return (
        <Tooltip
          key={idx}
          display="inline"
          content={
            isSensitive
              ? `隐私保护企业字段（${token.label}）：导出 Word/PDF 时从本地企业档案直接填充，不发送给 AI 或知识库`
              : `企业信息自动填充项（${token.label}）：导出 Word/PDF 时自动填充，技术标暗标模式下自动屏蔽`
          }
        >
          <span
            className={cn('mx-0.5 my-0 inline-flex items-center gap-1 rounded-sm px-1.5 py-0 indent-0 align-baseline leading-normal font-medium', isSensitive ? 'border border-violet-border bg-violet-soft text-violet-strong' : 'border border-primary-border bg-primary-soft text-primary-strong')}
            // 相对所在段落 / 表格字号缩小，刻度类无法表达
            style={{ fontSize: '0.88em' }}
          >
            {isSensitive ? <Lock className="size-3 shrink-0" /> : <Building2 className="size-3 shrink-0" />}
            <span>{token.label}</span>
          </span>
        </Tooltip>
      );
    }
    if (token.type === 'cert_tag') {
      return (
        <Tooltip
          key={idx}
          display="inline"
          content={
            token.sensitive
              ? `隐私保护证照原件（${token.label}）：导出时自动嵌入原件并叠加防盗用水印，不发送给 AI`
              : `企业证照原件贴图位（${token.label}）：导出时自动从证照库插图并叠加防盗用水印`
          }
        >
          <span
            className="mx-0.5 my-0 inline-flex items-center gap-1 rounded-sm border border-teal-border bg-teal-soft px-1.5 py-0 indent-0 align-baseline leading-normal font-medium text-teal"
            // 相对所在段落 / 表格字号缩小，刻度类无法表达
            style={{ fontSize: '0.88em' }}
          >
            <Stamp className="size-3 shrink-0" />
            {token.sensitive && <Lock className="size-3 shrink-0" />}
            <span>证照：{token.caption || token.label}</span>
          </span>
        </Tooltip>
      );
    }
    return <span key={idx}>{token.raw}</span>;
  });
}

function ChapterRichPreview({
  content,
  chapterTitle,
  illustrationUrl,
  isSubsectionMode = false,
  aiImageLoading,
  canWriteCompany = true,
  onGenerateForPlaceholder,
  onOpenIllustrationSettings,
  onOpenAssetSlot,
  onOpenCompanyProfile,
}: {
  content: string;
  chapterTitle: string;
  illustrationUrl: string;
  isSubsectionMode?: boolean;
  aiImageLoading: boolean;
  canWriteCompany?: boolean;
  onGenerateForPlaceholder: (suggestedTitle: string) => void;
  onOpenIllustrationSettings: () => void;
  onOpenAssetSlot?: (slotKey: string) => void;
  onOpenCompanyProfile?: (sensitive?: boolean) => void;
}) {
  const lines = content.split('\n');
  const blocks: React.ReactNode[] = [];
  let tableBuf: string[][] = [];
  let figureRendered = false;

  const renderFigureSlot = (captionText: string, key: string) => {
    const cleanCaption = (captionText || `${chapterTitle || '本章'}示意图`).trim();
    if (illustrationUrl) {
      return (
        <figure
          className="mx-0 my-4 rounded-lg border border-primary-border bg-primary-soft/50 px-4 py-3.5 text-center"
          key={key}
        >
          <img
            className="mx-auto mt-0 mb-2.5 block max-w-full max-h-85 rounded-sm border bg-card object-contain"
            src={illustrationUrl}
            alt={cleanCaption}
          />
          <figcaption
            className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground"
          >
            <span className="font-semibold text-foreground">{cleanCaption}</span>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={onOpenIllustrationSettings}
              className="h-6 px-2 py-0 text-2xs"
            >
              <ImageIcon /> 更换 / 调整配图
            </Button>
          </figcaption>
        </figure>
      );
    }
    return (
      <div
        className="mx-0 my-3.5 flex flex-wrap items-center justify-between gap-3 rounded-md border border-dashed border-input bg-muted/50 px-3.5 py-3"
        key={key}
      >
        <div className="flex min-w-0 flex-[1_1_260px] items-center gap-2">
          <ImageIcon className="size-4 shrink-0 text-primary" />
          <div className="text-xs leading-normal text-body">
            <strong>建议配图位置：</strong>《{cleanCaption}》
          </div>
        </div>
        <Tooltip content="未生成配图时，导出 Word/PDF 会自动忽略此占位" wrapperClassName="shrink-0">
          <Button
            variant="soft"
            size="sm"
            type="button"
            disabled={aiImageLoading}
            onClick={() => onGenerateForPlaceholder(cleanCaption)}
            className="shrink-0 h-6.5 px-2.5 py-0 text-xs"
          >
            {aiImageLoading ? <Spinner aria-hidden="true" className="size-3" /> : <Sparkles />}
            <span>{aiImageLoading ? '生成配图中...' : '生成此配图'}</span>
          </Button>
        </Tooltip>
      </div>
    );
  };

  const flushTable = (keyPrefix: string) => {
    if (tableBuf.length === 0) return;
    const rows = tableBuf.filter((r) => !r.every((c) => /^[-:\s]*$/.test(c)));
    tableBuf = [];
    if (rows.length === 0) return;
    const header = rows[0];
    const bodyRows = rows.slice(1);
    blocks.push(
      <Table key={keyPrefix} containerClassName="my-3" className="text-xs">
          <TableHeader>
            <TableRow>
              {header.map((cell, ci) => (
                <TableHead key={ci}>{renderInlineRichText(cell)}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          {bodyRows.length > 0 && (
            <TableBody>
              {bodyRows.map((row, ri) => (
                <TableRow key={ri}>
                  {header.map((_, ci) => (
                    <TableCell key={ci}>{renderInlineRichText(row[ci] ?? '')}</TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          )}
      </Table>,
    );
  };

  lines.forEach((rawLine, idx) => {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.split('|').length >= 3) {
      tableBuf.push(
        trimmed
          .slice(1, -1)
          .split('|')
          .map((c) => c.trim()),
      );
      return;
    }
    if (tableBuf.length > 0) {
      flushTable(`tbl-${idx}`);
    }

    if (!trimmed) return;
    if (/^[-—*_·~\s]+$/.test(trimmed)) return;

    const standaloneCert = matchStandaloneCertLine(trimmed);
    if (standaloneCert) {
      blocks.push(
        <div
          className="mx-0 my-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-teal-border bg-teal-soft px-3.5 py-3"
          key={`cert-${idx}`}
        >
          <Tooltip
            display="block"
            content="导出 Word/PDF 时将从企业证照库自动居中贴图并叠加防盗用水印（技术标暗标模式下自动屏蔽）"
            wrapperClassName="flex min-w-0 w-auto flex-[1_1_280px] items-center gap-2.5"
          >
            <Stamp className="size-4 shrink-0 text-teal" />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5 text-sm">
                <strong className="text-foreground">
                  证照原件贴图位：{standaloneCert.caption || standaloneCert.label}
                </strong>
                {standaloneCert.sensitive && (
                  <Badge variant="violet">
                    <Lock />
                    <span>隐私保护原件</span>
                  </Badge>
                )}
              </div>
            </div>
          </Tooltip>
          {onOpenAssetSlot && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => onOpenAssetSlot(standaloneCert.slotKey)}
              className="shrink-0 h-6.5 px-2.5 py-0 text-xs"
            >
              <span>{canWriteCompany ? '查看 / 上传该证照' : '查看该证照'}</span>
              <ArrowRight />
            </Button>
          )}
        </div>,
      );
      return;
    }

    if (matchStandaloneShareholdersTableLine(trimmed)) {
      blocks.push(
        <div
          className="mx-0 my-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-violet-border bg-violet-soft px-3.5 py-3"
          key={`sh-tbl-${idx}`}
        >
          <div className="flex min-w-0 flex-[1_1_280px] items-center gap-2.5">
            <Table2 className="size-4 shrink-0 text-violet-strong" />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5 text-sm">
                <strong className="text-foreground">股东名单及出资结构表</strong>
                <Tooltip content="导出时直接从企业档案生成标准股东信息表格（暗标模式下自动屏蔽）">
                  <Badge variant="violet" className="bg-card">
                    <Lock />
                    <span>导出自动生成表格 · 不传 AI</span>
                  </Badge>
                </Tooltip>
              </div>
            </div>
          </div>
          {onOpenCompanyProfile && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => onOpenCompanyProfile(true)}
              className="shrink-0 h-6.5 px-2.5 py-0 text-xs"
            >
              <span>{canWriteCompany ? '维护股东名单' : '查看企业档案'}</span>
              <ArrowRight />
            </Button>
          )}
        </div>,
      );
      return;
    }

    const standaloneFig = trimmed.match(STANDALONE_FIG_RE);
    if (standaloneFig) {
      if (!figureRendered) {
        figureRendered = true;
        blocks.push(renderFigureSlot(standaloneFig[1], `fig-${idx}`));
      }
      return;
    }

    const inlineFig = trimmed.match(INLINE_FIG_RE);
    const displayLine = inlineFig ? trimmed.replace(INLINE_FIG_RE, '《$1》') : trimmed;

    if (SUB_HEADING_PREVIEW_RE.test(displayLine) && displayLine.length <= 60) {
      const cleanHeading = displayLine.replace(/^#{1,4}\s+/, '');
      const isMajor = /^[一二三四五六七八九十]+[、.．]/.test(cleanHeading) || trimmed.startsWith('# ');
      blocks.push(
        <div
          className={cn('mb-1.5 leading-normal font-bold text-foreground', isMajor ? 'mt-5 text-base' : 'mt-3 text-base')}
          key={`h-${idx}`}
        >
          {renderInlineRichText(cleanHeading)}
        </div>,
      );
    } else {
      blocks.push(
        <p
          className={cn(
            'mx-0 mt-0 mb-2 leading-relaxed',
            /^(?:图|表)\d/.test(displayLine) ? 'text-center text-xs text-muted-foreground' : 'text-left text-base text-body',
            /^[-*•]/.test(displayLine) || /^(?:图|表)\d/.test(displayLine) ? 'indent-0' : 'indent-[2em]',
          )}
          key={`p-${idx}`}
        >
          {renderInlineRichText(displayLine)}
        </p>,
      );
    }

    if (inlineFig && !figureRendered) {
      figureRendered = true;
      blocks.push(renderFigureSlot(inlineFig[1], `fig-inline-${idx}`));
    }
  });

  if (tableBuf.length > 0) {
    flushTable('tbl-end');
  }

  if (illustrationUrl && !figureRendered && !isSubsectionMode) {
    blocks.push(renderFigureSlot(`${chapterTitle || '本章'}示意图`, 'fig-end'));
  }

  return <div>{blocks}</div>;
}

function asRecordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return item as Record<string, unknown>;
    }
    return { content: String(item ?? '') };
  });
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      return String(v).trim();
    }
  }
  return '';
}

function collectOutlineTitles(nodes: OutlineNode[]): Set<string> {
  const titles = new Set<string>();
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      if (node.title) titles.add(node.title.trim().toLowerCase());
      if (node.children && node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return titles;
}

let outlineNodeIdSeq = 0;

/** 生成在 usedIds 集合内绝对唯一的稳定大纲节点 ID（用于新建章节/子章节及无 ID 历史节点临时 UI ID） */
function generateUniqueOutlineNodeId(prefix: string, usedIds?: Set<string>): string {
  const safePrefix = (prefix || 'node').replace(/[^a-zA-Z0-9_-]/g, '_');
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const uuidPart =
      typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
        : `${Date.now().toString(36)}_${(++outlineNodeIdSeq).toString(36)}_${Math.random()
            .toString(36)
            .slice(2, 8)}`;
    const cand = `${safePrefix}_${uuidPart}`;
    if (!usedIds || !usedIds.has(cand)) {
      usedIds?.add(cand);
      return cand;
    }
  }
  const fallback = `${safePrefix}_${Date.now().toString(36)}_${(++outlineNodeIdSeq).toString(36)}`;
  usedIds?.add(fallback);
  return fallback;
}

function collectOutlineNodeIds(nodes: OutlineNode[], target: Set<string> = new Set()): Set<string> {
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      const nid = typeof node.id === 'string' ? node.id.trim() : '';
      if (nid) target.add(nid);
      if (Array.isArray(node.children) && node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return target;
}

function containsOutlineNodeId(nodes: OutlineNode[], nodeId: string): boolean {
  for (const node of nodes) {
    if (node.id === nodeId) return true;
    if (Array.isArray(node.children) && node.children.length > 0 && containsOutlineNodeId(node.children, nodeId)) {
      return true;
    }
  }
  return false;
}

function normalizeRawOutlineNodeId(rawId: unknown): string {
  if (typeof rawId !== 'string') return '';
  const trimmed = rawId.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'null' || lower === 'none' || lower === 'undefined') return '';
  return trimmed;
}

/** 递归确保大纲节点均具备唯一 id 与规范的 children/level；缺失或重复 id 时记录到 syntheticIds，保存时交由后端补齐稳定 ID */
function normalizeOutlineNodes(
  rawNodes: OutlineNode[],
  prefix: string = 'node',
  depth: number = 1,
  syntheticIds?: Set<string>,
): OutlineNode[] {
  const seenIds = new Set<string>();
  const walk = (list: OutlineNode[], level: number, pathPrefix: string): OutlineNode[] => {
    return list.map((node, idx) => {
      const candidate = normalizeRawOutlineNodeId(node.id);
      let safeId = candidate;
      if (!safeId || seenIds.has(safeId)) {
        safeId = generateUniqueOutlineNodeId(`${pathPrefix}_${idx}`, seenIds);
        syntheticIds?.add(safeId);
      } else {
        seenIds.add(safeId);
      }
      const children = Array.isArray(node.children)
        ? walk(node.children, level + 1, `${pathPrefix}_${idx}`)
        : [];
      return {
        ...node,
        id: safeId,
        title: (node.title || '').trim() || `未命名章节 ${idx + 1}`,
        level: typeof node.level === 'number' && node.level > 0 ? node.level : level,
        children,
      };
    });
  };
  return walk(rawNodes, depth, prefix);
}

/** 构造提交后端保存的大纲节点树：保留全部真实/新建节点 id，仅将无 ID 历史节点的前端临时 UI id 置空以触发后端平滑迁移 */
function prepareOutlineNodesForSave(
  nodes: OutlineNode[],
  syntheticIds: ReadonlySet<string>,
): OutlineNode[] {
  if (syntheticIds.size === 0) return nodes;
  const walk = (list: OutlineNode[]): OutlineNode[] =>
    list.map((node) => ({
      ...node,
      id: syntheticIds.has(node.id) ? '' : node.id,
      children: Array.isArray(node.children) ? walk(node.children) : [],
    }));
  return walk(nodes);
}

function parseCoverageRate(coverage: Record<string, unknown> | null): number | null {
  if (!coverage) return null;
  const cData =
    coverage.data && typeof coverage.data === 'object' && !Array.isArray(coverage.data)
      ? (coverage.data as Record<string, unknown>)
      : coverage;
  const coveredRaw = asRecordList(cData.covered_detail);
  const uncoveredRaw = asRecordList(cData.uncovered_detail);
  const hasAnyMeta =
    (cData.coverage_rate !== undefined && cData.coverage_rate !== null) ||
    coveredRaw.length > 0 ||
    uncoveredRaw.length > 0 ||
    Number(cData.total_items ?? 0) > 0;
  if (!hasAnyMeta) return null;
  return computeScoreCoverageViewMetrics(cData, coveredRaw.length, uncoveredRaw.length)
    .coverageRateNum;
}

/** 从评分覆盖诊断结果建立「章节标题 -> 关联评分项名称列表」映射，便于大纲树直接展示评分名称 */
function buildSectionScoreMap(scoreCoverage: Record<string, unknown> | null): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!scoreCoverage) return map;
  const cData =
    scoreCoverage.data && typeof scoreCoverage.data === 'object' && !Array.isArray(scoreCoverage.data)
      ? (scoreCoverage.data as Record<string, unknown>)
      : scoreCoverage;
  const coveredRaw = asRecordList(cData.covered_detail);
  for (const row of coveredRaw) {
    const sec = pickString(row, 'matched_section', 'section');
    const scoreItem = pickString(row, 'score_item', 'item', 'name');
    if (!sec || !scoreItem) continue;
    const key = sec.trim().toLowerCase();
    const list = map.get(key) || [];
    if (!list.includes(scoreItem)) list.push(scoreItem);
    map.set(key, list);
  }
  return map;
}

interface CoverageRow {
  key: string;
  covered: boolean;
  category: string;
  score_item: string;
  score: string;
  criteria: string;
  matched_section: string;
  suggested_section: string;
  suggested_parent_id: string;
  suggested_parent_title: string;
  suggestion: string;
}

export interface CoverageAddItem {
  title: string;
  scoreItem: string;
  suggestedParentId?: string;
  suggestedParentTitle?: string;
}

function findOutlineNodeByTitle(nodes: OutlineNode[], targetTitle: string): OutlineNode | null {
  const norm = targetTitle.trim().toLowerCase();
  if (!norm) return null;
  for (const node of nodes) {
    if ((node.title || '').trim().toLowerCase() === norm) {
      return node;
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      const found = findOutlineNodeByTitle(node.children, targetTitle);
      if (found) return found;
    }
  }
  return null;
}

function resolveSuggestedParentNode(
  outlineNodes: OutlineNode[],
  suggestedParentId?: string,
  suggestedParentTitle?: string,
): { node: OutlineNode; depth: number } | null {
  const pid = (suggestedParentId || '').trim();
  if (pid) {
    const loc = findNodeLocation(outlineNodes, pid);
    if (loc && loc.depth < MAX_OUTLINE_LEVEL) {
      return { node: loc.node, depth: loc.depth };
    }
  }
  const ptitle = (suggestedParentTitle || '').trim();
  if (ptitle) {
    const matched = findOutlineNodeByTitle(outlineNodes, ptitle);
    if (matched) {
      const loc = findNodeLocation(outlineNodes, matched.id);
      if (loc && loc.depth < MAX_OUTLINE_LEVEL) {
        return { node: loc.node, depth: loc.depth };
      }
    }
  }
  return null;
}

function ScoreCoveragePanel({
  scoreCoverage,
  outlineNodes,
  syncing,
  feedbackMsg,
  onAddSectionToOutline,
  onAddAllUncovered,
  onRecheck,
  rechecking = false,
}: {
  scoreCoverage: Record<string, unknown>;
  outlineNodes: OutlineNode[];
  syncing: boolean;
  feedbackMsg: string;
  onAddSectionToOutline: (item: CoverageAddItem) => Promise<void>;
  onAddAllUncovered: (items: CoverageAddItem[]) => Promise<void>;
  onRecheck?: () => void;
  rechecking?: boolean;
}) {
  const cData: Record<string, unknown> =
    scoreCoverage?.data && typeof scoreCoverage.data === 'object' && !Array.isArray(scoreCoverage.data)
      ? (scoreCoverage.data as Record<string, unknown>)
      : scoreCoverage;

  const existingTitles = collectOutlineTitles(outlineNodes);
  const usedAiBadge = Boolean(cData.used_ai);
  const aiFallbackWarning = cData.used_ai === false;
  const savedTimeLabel = formatSavedCoverageTime(cData.checked_at);

  const uncoveredRaw = asRecordList(cData.uncovered_detail);
  const coveredRaw = asRecordList(cData.covered_detail);

  const [showTable, setShowTable] = useState<boolean>(false);
  const [filter, setFilter] = useState<'all' | 'uncovered' | 'covered'>(() =>
    uncoveredRaw.length > 0 ? 'uncovered' : 'all',
  );

  const uncoveredRows: CoverageRow[] = uncoveredRaw.map((item, idx) => ({
    key: `uncov-${idx}`,
    covered: false,
    category: pickString(item, 'category', 'type'),
    score_item: pickString(item, 'score_item', 'item', 'name') || `未命名评分项 ${idx + 1}`,
    score:
      item.score !== undefined && item.score !== null && String(item.score).trim() !== ''
        ? String(item.score)
        : '',
    criteria: pickString(item, 'criteria', 'full_score_criteria', 'scoring_criteria', 'description'),
    matched_section: '',
    suggested_section: pickString(item, 'suggested_section'),
    suggested_parent_id: pickString(item, 'suggested_parent_id'),
    suggested_parent_title: pickString(item, 'suggested_parent_title'),
    suggestion: pickString(item, 'suggestion'),
  }));

  let coveredRows: CoverageRow[] = coveredRaw.map((item, idx) => ({
    key: `cov-${idx}`,
    covered: true,
    category: pickString(item, 'category', 'type'),
    score_item: pickString(item, 'score_item', 'item', 'name') || `评分项 ${idx + 1}`,
    score:
      item.score !== undefined && item.score !== null && String(item.score).trim() !== ''
        ? String(item.score)
        : '',
    criteria: pickString(item, 'criteria', 'full_score_criteria', 'scoring_criteria', 'description'),
    matched_section: pickString(item, 'matched_section', 'section'),
    suggested_section: '',
    suggested_parent_id: '',
    suggested_parent_title: '',
    suggestion: pickString(item, 'suggestion'),
  }));

  if (
    coveredRows.length === 0 &&
    uncoveredRows.length === 0 &&
    cData.coverage_map &&
    typeof cData.coverage_map === 'object' &&
    !Array.isArray(cData.coverage_map)
  ) {
    coveredRows = Object.entries(cData.coverage_map as Record<string, unknown>).map(([k, v], idx) => ({
      key: `map-${idx}`,
      covered: true,
      category: '',
      score_item: k,
      score: '-',
      criteria: '',
      matched_section: String(v ?? ''),
      suggested_section: '',
      suggested_parent_id: '',
      suggested_parent_title: '',
      suggestion: '',
    }));
  }

  const allRows: CoverageRow[] = [...uncoveredRows, ...coveredRows];
  const effectiveFilter = filter === 'uncovered' && uncoveredRows.length === 0 ? 'all' : filter;
  const filteredRows = allRows.filter((row) => {
    if (effectiveFilter === 'uncovered') return !row.covered;
    if (effectiveFilter === 'covered') return row.covered;
    return true;
  });

  const {
    coveredScore,
    totalScore,
    hasScores,
    missingScore,
    coveredItemsCount,
    uncoveredItemsCount,
    totalItemsCount,
    coverageRateNum,
    rateTone,
    statusBadgeLabel,
  } = computeScoreCoverageViewMetrics(cData, coveredRows.length, uncoveredRows.length);

  const pendingToAdd = uncoveredRows.filter((row) => {
    const targetTitle = (row.suggested_section || row.score_item).trim().toLowerCase();
    return targetTitle !== '' && !existingTitles.has(targetTitle);
  });

  return (
    <div className="flex flex-col gap-3">
      {aiFallbackWarning && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>
            当前未启用目录 AI 模型或调用异常，本次仅按标题规则粗略匹配，建议检查模型配置后点击「重新 AI 核对」。
          </AlertDescription>
        </Alert>
      )}

      {/* 紧凑覆盖摘要条（替代 4 张大型 KPI 卡片，默认折叠逐项对照表）：标题与操作按钮同行，覆盖统计另起一行 */}
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border bg-muted/50 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 flex-[1_1_200px] flex-wrap items-center gap-1.5">
            <Target className="size-4 shrink-0 text-success" />
            <strong className="text-sm text-foreground">评分项漏项核对</strong>
            {usedAiBadge && (
              <Badge variant="primary" size="sm" className="text-2xs">
                <Sparkles className="size-3" />
                <span>AI 语义核对</span>
              </Badge>
            )}
            {savedTimeLabel && (
              <span className="text-2xs text-muted-foreground tabular-nums">
                已保存 · {savedTimeLabel}
              </span>
            )}
          </div>

          <div className="flex max-w-full flex-wrap items-center gap-2">
            {uncoveredRows.length > 0 && (
              <Tooltip
                title="一键新增缺漏评分章节"
                content="不会覆盖或删除您现有的目录：有父章归属建议时优先作为子节挂入对应父章，其余追加为一级章并自动保存。"
              >
                <Button
                  variant={pendingToAdd.length === 0 ? 'secondary' : 'primary'}
                  size="sm"
                  type="button"
                  onClick={() => {
                    const items: CoverageAddItem[] = pendingToAdd.map((r) => ({
                      title: (r.suggested_section || r.score_item).trim(),
                      scoreItem: r.score_item,
                      suggestedParentId: r.suggested_parent_id || undefined,
                      suggestedParentTitle: r.suggested_parent_title || undefined,
                    }));
                    void onAddAllUncovered(items);
                  }}
                  disabled={syncing || rechecking || pendingToAdd.length === 0}
                >
                  {syncing ? <Spinner aria-hidden="true" className="size-3.5" /> : <Plus />}
                  {syncing
                    ? '正在新增并重算...'
                    : pendingToAdd.length === 0
                      ? '缺漏已全部加入目录'
                      : `一键新增 ${pendingToAdd.length} 个缺漏章节`}
                </Button>
              </Tooltip>
            )}
            <Button
              variant="secondary"
              size="sm"
              type="button"
              aria-expanded={showTable}
              onClick={() => setShowTable((prev) => !prev)}
            >
              {showTable ? <ChevronDown /> : <ChevronRight />}
              <span>
                {showTable ? '收起逐项对照表' : `展开逐项对照表 (${allRows.length}项)`}
              </span>
            </Button>
            {onRecheck && (
              <Tooltip content="调用轻量 AI 语义核对，精准对齐同义章节并推荐缺漏项归属父章">
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={onRecheck}
                  disabled={rechecking || syncing}
                >
                  <RefreshCw className={rechecking ? 'animate-spin' : ''} />
                  <span>{rechecking ? 'AI 语义核对中...' : '重新 AI 核对'}</span>
                </Button>
              </Tooltip>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs">
          <div className="inline-flex items-center gap-2">
            <span className="text-muted-foreground">覆盖率</span>
            <strong className={cn('text-base tabular-nums', toneTextStrong[rateTone])}>
              {coverageRateNum}%
            </strong>
            <Badge variant={rateTone} size="sm">
              {statusBadgeLabel}
            </Badge>
          </div>

          {hasScores && (
            <span className="text-body tabular-nums">
              已承接 <strong>{coveredScore}</strong> / {totalScore} 分
              {missingScore > 0 && (
                <span className="ml-1.5 font-medium text-destructive">
                  （缺漏 {missingScore} 分）
                </span>
              )}
            </span>
          )}

          <span className="text-muted-foreground tabular-nums">
            已覆盖 <strong className="text-success-strong">{coveredItemsCount}</strong> / {totalItemsCount} 项
            {uncoveredItemsCount > 0 && (
              <span className="ml-1.5 font-semibold text-destructive">
                · 未覆盖 {uncoveredItemsCount} 项
              </span>
            )}
          </span>
          {!hasScores && totalItemsCount > 0 && (
            <span className="text-muted-foreground">（标书未设单项分值，按项数统计）</span>
          )}
        </div>
      </div>

      {/* 实时补齐反馈条 */}
      {feedbackMsg && (
        <Alert variant="success">
          <CheckCircle2 />
          <AlertDescription>{feedbackMsg}</AlertDescription>
        </Alert>
      )}

      {/* 展开后显示筛选栏与评分细则 ↔ 标书目录逐项对照表 */}
      {showTable && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
            <ToggleGroup
              type="single"
              variant="segmented"
              rovingFocus={false}
              aria-label="评分覆盖筛选"
              value={effectiveFilter}
              onValueChange={(next) => {
                // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                if (next) setFilter(next as typeof filter);
              }}
            >
              {(
                [
                  { key: 'all' as const, label: '全部', count: allRows.length },
                  { key: 'uncovered' as const, label: '未覆盖·预警', count: uncoveredRows.length },
                  { key: 'covered' as const, label: '已覆盖', count: coveredRows.length },
                ]
              ).map((btn) => (
                <ToggleGroupItem key={btn.key} value={btn.key}>
                  <span>{btn.label}</span>
                  <TabsCount
                    className={cn(btn.key === 'uncovered' && btn.count > 0 && effectiveFilter !== 'uncovered' && 'bg-destructive-soft text-destructive')}
                  >
                    {btn.count}
                  </TabsCount>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

      {/* 评分细则 ↔ 标书目录逐项对照表 */}
      {filteredRows.length > 0 ? (
        <Table containerClassName="max-w-full overflow-x-auto">
          <TableHeader>
            <TableRow>
              <TableHead className="w-23">状态</TableHead>
              <TableHead className="w-22">类别</TableHead>
              <TableHead className="w-42.5">评分项名称</TableHead>
              {hasScores && <TableHead className="w-18.5">分值</TableHead>}
              <TableHead>评分标准要求</TableHead>
              <TableHead className="w-55">对应目录章节 / 建议补充章节</TableHead>
              <TableHead className="w-31 text-center">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filteredRows.map((row) => {
              const targetTitle = (row.suggested_section || row.score_item).trim();
              const alreadyInOutline = !row.covered && existingTitles.has(targetTitle.toLowerCase());
              const formattedScore = hasScores ? formatCoverageRowScore(row.score) : null;
              const resolvedParent = !row.covered
                ? resolveSuggestedParentNode(
                    outlineNodes,
                    row.suggested_parent_id,
                    row.suggested_parent_title,
                  )
                : null;
              const displayParentTitle =
                resolvedParent?.node.title || row.suggested_parent_title || '';

              return (
                <TableRow key={row.key} tone={row.covered ? undefined : 'danger'}>
                  <TableCell className="align-top">
                    {row.covered ? (
                      <Badge variant="success">
                        <CheckCircle2 /> 已覆盖
                      </Badge>
                    ) : (
                      <Badge variant="danger">
                        <AlertTriangle /> 未覆盖
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="align-top">
                    {row.category ? (
                      <Badge variant="neutral">{row.category}</Badge>
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="align-top leading-normal font-semibold text-foreground">
                    {row.score_item}
                  </TableCell>
                  {hasScores && (
                    <TableCell className="align-top">
                      {formattedScore ? (
                        <Badge variant="primary" className="tabular-nums">
                          {formattedScore}
                        </Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">-</span>
                      )}
                    </TableCell>
                  )}
                  <TableCell className="align-top text-xs leading-normal text-muted-foreground">
                    {row.criteria || <span className="text-muted-foreground">-</span>}
                  </TableCell>
                  <TableCell className="align-top leading-normal">
                    {row.covered ? (
                      <span
                          className="inline-block rounded-sm border bg-muted/50 px-2.5 py-1 text-xs font-medium text-foreground"
                      >
                        {row.matched_section || '已匹配目录章节'}
                      </span>
                    ) : (
                      <div>
                        <div className="text-xs font-semibold text-warning-strong">
                          {displayParentTitle
                            ? `建议挂入《${displayParentTitle}》→ ${targetTitle}`
                            : `建议章节：${targetTitle}`}
                        </div>
                        {row.suggestion && (
                          <div className="mt-1 text-xs text-muted-foreground">
                            {row.suggestion}
                          </div>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-center align-top">
                    {row.covered ? (
                      <span className="text-muted-foreground">—</span>
                    ) : alreadyInOutline ? (
                      <Badge variant="success">
                        <Check /> 已在目录中
                      </Badge>
                    ) : (
                      <Button
                        variant="soft"
                        size="sm"
                        type="button"
                        disabled={syncing || rechecking || !targetTitle}
                        onClick={() =>
                          void onAddSectionToOutline({
                            title: targetTitle,
                            scoreItem: row.score_item,
                            suggestedParentId: row.suggested_parent_id || undefined,
                            suggestedParentTitle: row.suggested_parent_title || undefined,
                          })
                        }
                        className="h-7 px-2.5 py-0"
                      >
                        <Plus /> 补齐此项
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : (
        <Empty className="rounded-md border bg-muted/50 py-8">
          <EmptyDescription>
            {effectiveFilter === 'uncovered' ? '当前目录已覆盖全部评分项，暂无漏分风险。' : '当前筛选条件下无数据'}
          </EmptyDescription>
        </Empty>
      )}
        </>
      )}
    </div>
  );
}

export default function GeneratePage() {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const canHover = useCanHover();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const requestedDrawer = searchParams.get('drawer');
  const requestedChapterId = searchParams.get('chapterId')?.trim() || '';
  const requestedChapterTitle = searchParams.get('chapterTitle')?.trim() || '';
  const requestedSubNodeId = searchParams.get('subNodeId')?.trim() || '';
  const requestedHighlight = searchParams.get('highlight')?.trim() || '';
  const requestedRevision = searchParams.get('revision')?.trim() || '';
  const requestedJumpDrawer: 'supplement' | 'revision' | null =
    requestedDrawer === 'supplement' || requestedDrawer === 'revision'
      ? requestedDrawer
      : requestedRevision
        ? 'revision'
        : null;
  const hasGenerateJumpParam =
    requestedTab === 'generate' ||
    Boolean(requestedJumpDrawer) ||
    Boolean(requestedChapterId) ||
    Boolean(requestedChapterTitle) ||
    Boolean(requestedSubNodeId) ||
    Boolean(requestedHighlight) ||
    Boolean(requestedRevision);
  const { currentProjectId, projects, refreshProjects, user, authRequired } = useAppStore();
  const canManageLlm = hasPermission(user, 'settings.llm', authRequired);
  const canWriteCompany = hasPermission(user, 'company.write', authRequired);
  const selectedProjectId = currentProjectId || '';
  const currentProjectWorkflow = useMemo<ProjectWorkflow | null>(
    () => projects.find((p) => p.id === selectedProjectId)?.workflow || null,
    [projects, selectedProjectId],
  );
  const [activeSection, setActiveSection] = useState<'outline' | 'generate'>(() =>
    hasGenerateJumpParam ? 'generate' : 'outline',
  );
  const [error, setError] = useState<string>('');
  const errorBarRef = useRef<HTMLDivElement | null>(null);

  // Tab 1: Outline & Template Library & Live Score Coverage
  const [loading, setLoading] = useState(false);
  const [outlineTaskId, setOutlineTaskId] = useState<string | null>(null);
  const [generatingProgress, setGeneratingProgress] = useState<string>('');
  const [outlineMode, setOutlineMode] = useState<string>('aligned');
  const outlineModeRef = useRef(outlineMode);
  outlineModeRef.current = outlineMode;
  const [outlineNodes, setOutlineNodes] = useState<OutlineNode[]>([]);
  const [outlineResult, setOutlineResult] = useState<Record<string, unknown> | null>(null);
  const [outlineBasis, setOutlineBasis] = useState<{
    mode: string;
    scoringItems: Array<{ category: string; item: string; score: unknown }>;
    matchedCount: number;
    totalItems: number;
  } | null>(null);
  const [outlineDirty, setOutlineDirty] = useState(false);
  const outlineDirtyRef = useRef(outlineDirty);
  outlineDirtyRef.current = outlineDirty;
  // 点击「AI 生成目录」后到真正提交前的探测阶段（查询运行中任务 / 已有目录），防止连点重复提交
  const [outlineGenChecking, setOutlineGenChecking] = useState(false);
  const outlineGenCheckingRef = useRef(false);
  const [outlineSaving, setOutlineSaving] = useState(false);
  const [outlineSaveMsg, setOutlineSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [editingNode, setEditingNode] = useState<string | null>(null);
  const editingNodeRef = useRef<string | null>(editingNode);
  editingNodeRef.current = editingNode;
  const [editText, setEditText] = useState<string>('');

  // Standard directory template drawer inside Tab 1
  const [showTemplateDrawer, setShowTemplateDrawer] = useState(false);
  const [structureLoadingKey, setStructureLoadingKey] = useState<string | null>(null);
  const [structureTaskId, setStructureTaskId] = useState<string | null>(null);
  const [structureProgress, setStructureProgress] = useState<{
    progress: number;
    message: string;
    elapsed: number;
    label: string;
  } | null>(null);
  const structurePollTokenRef = useRef(0);
  const [showOverwriteConfirm, setShowOverwriteConfirm] = useState(false);
  const [overwriteMsg, setOverwriteMsg] = useState<string>('');
  const [pendingConfirmAction, setPendingConfirmAction] = useState<PendingConfirmAction | null>(null);
  const openConfirmDialog = (action: PendingConfirmAction, message: string) => {
    setPendingConfirmAction(action);
    setOverwriteMsg(message);
    setShowOverwriteConfirm(true);
  };
  const [hasSavedOutline, setHasSavedOutline] = useState(false);
  const [outlineCoverageStale, setOutlineCoverageStale] = useState(false);
  const [showRegenBar, setShowRegenBar] = useState(false);
  const [outlineFeedback, setOutlineFeedback] = useState<string>('');
  const [outlineRewriteRunning, setOutlineRewriteRunning] = useState<boolean>(false);
  // C1: 大纲跨章拖拽、快捷移动与多版本历史回退状态
  const [draggingOutlineId, setDraggingOutlineId] = useState<string | null>(null);
  const [outlineDropIntent, setOutlineDropIntent] = useState<OutlineDropIntent | null>(null);
  const outlineDropIntentRef = useRef<OutlineDropIntent | null>(null);
  const [moveMenuNodeId, setMoveMenuNodeId] = useState<string | null>(null);
  const [moveTargetId, setMoveTargetId] = useState<string>('');
  const [movePosition, setMovePosition] = useState<OutlineMovePosition>('after');
  const [outlineVersions, setOutlineVersions] = useState<OutlineVersionItem[]>([]);
  const [outlineVersionsLoading, setOutlineVersionsLoading] = useState(false);
  const [showOutlineVersions, setShowOutlineVersions] = useState(false);
  const [previewOutlineVersionId, setPreviewOutlineVersionId] = useState<string | null>(null);
  const [restoringOutlineVersionId, setRestoringOutlineVersionId] = useState<string | null>(null);
  const outlineBottomAddRef = useRef<HTMLButtonElement | null>(null);
  const chapterNodeIdMapRef = useRef<Record<string, string>>({});
  const syntheticOutlineNodeIdsRef = useRef<Set<string>>(new Set());
  const usedOutlineNodeIdsRef = useRef<Set<string>>(new Set());

  // Live Score Coverage inside Tab 1
  const [scoreCoverage, setScoreCoverage] = useState<Record<string, unknown> | null>(null);
  const scoreCoverageRef = useRef<Record<string, unknown> | null>(null);
  scoreCoverageRef.current = scoreCoverage;
  const [coverageStatus, setCoverageStatus] = useState<'idle' | 'loading' | 'ready' | 'no_matrix' | 'error'>('idle');
  const [coverageInfoMsg, setCoverageInfoMsg] = useState<string>('');
  const [coverageSyncing, setCoverageSyncing] = useState(false);
  const [coverageFeedbackMsg, setCoverageFeedbackMsg] = useState<string>('');
  const [coverageTaskId, setCoverageTaskId] = useState<string | null>(null);
  const coverageTaskIdRef = useRef<string | null>(null);
  coverageTaskIdRef.current = coverageTaskId;
  const [coverageProgress, setCoverageProgress] = useState<{
    progress: number;
    message: string;
    elapsed: number;
  } | null>(null);
  const coverageSeqRef = useRef(0);
  const coveragePollTokenRef = useRef(0);

  // Tab 2: Master-Detail Chapter Writing & Revision Workbench
  const [chapters, setChapters] = useState<ChapterWithSubsections[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersLoadedProjectId, setChaptersLoadedProjectId] = useState<string>('');
  const [chaptersError, setChaptersError] = useState<string>('');
  const chaptersReqSeqRef = useRef(0);
  const [selectedChapterId, setSelectedChapterId] = useState<string>('');
  const [contentLoadedChapterId, setContentLoadedChapterId] = useState<string>('');
  // C3: 左侧章节展开到小章节（叶子节点）+ 单小节聚焦编辑/独立生成状态
  const [expandedSidebarChapterIds, setExpandedSidebarChapterIds] = useState<Record<string, boolean>>({});
  const [selectedSubsectionId, setSelectedSubsectionId] = useState<string | null>(null);
  const selectedSubsectionIdRef = useRef<string | null>(null);
  selectedSubsectionIdRef.current = selectedSubsectionId;
  const pendingSubsectionIdRef = useRef<string | null>(null);
  const [chapterSubsections, setChapterSubsections] = useState<ParsedSubsectionItem[]>([]);
  const [selectedTargetSubNodeIds, setSelectedTargetSubNodeIds] = useState<string[]>([]);
  // 跨章勾选左侧子节时暂存目标小节 ID，防止 selectedChapterId 切换 effect 清空刚勾选的作用范围
  const pendingTargetSubNodeIdsRef = useRef<{ chapterId: string; ids: string[] } | null>(null);
  const [subsectionContent, setSubsectionContent] = useState<string>('');
  const [subsectionDirty, setSubsectionDirty] = useState(false);
  const subsectionDirtyRef = useRef(false);
  subsectionDirtyRef.current = subsectionDirty;
  const [subsectionSaving, setSubsectionSaving] = useState(false);
  const [subsectionGenerating, setSubsectionGenerating] = useState(false);
  const [subsectionRevisionInstruction, setSubsectionRevisionInstruction] = useState<string>('');
  const [pendingHighlight, setPendingHighlight] = useState<{
    chapterId: string;
    marker: string;
    subNodeId?: string;
  } | null>(null);
  const pendingEditorSelectionRef = useRef<{ start: number; end: number; content?: string } | null>(null);
  // 跨页跳转一次性意图缓存：确保 selectedChapterId 切换 useEffect 不会把 URL 刚打开的抽屉和预填意见重置掉
  const pendingJumpIntentRef = useRef<{
    chapterId: string;
    drawer?: 'supplement' | 'revision' | null;
    revision?: string;
    subNodeId?: string | null;
  } | null>(null);
  // 记录 selectedChapterId 加载 effect 最近一次已执行的章节，消除首次挂载同批次 commit 顺序竞争
  const lastChapterEffectIdRef = useRef<string>('');
  const [genMode, setGenMode] = useState<string>(
    () => usePreferencesStore.getState().defaultGenMode,
  );
  const genModeRef = useRef(genMode);
  genModeRef.current = genMode;
  const [chapterLoading, setChapterLoading] = useState(false);
  const [streamContent, setStreamContent] = useState<string>('');
  const streamContentRef = useRef(streamContent);
  streamContentRef.current = streamContent;
  const lastStreamWarningRef = useRef<string>('');
  const [chapterSupplement, setChapterSupplement] = useState<string>('');
  const [chapterHints, setChapterHints] = useState<ChapterHints | null>(null);
  const [chapterHasIllustration, setChapterHasIllustration] = useState(false);
  const [chapterIllustrationUrl, setChapterIllustrationUrl] = useState<string>('');
  const [activeToolDrawer, setActiveToolDrawer] = useState<GenerateToolDrawer>(
    () => (requestedJumpDrawer ? 'revision' : 'none'),
  );
  // 内嵌「本章补充素材」折叠态与编辑区局部框选状态
  const [supplementCollapsibleOpen, setSupplementCollapsibleOpen] = useState<boolean>(
    () => requestedJumpDrawer === 'supplement',
  );
  const [editorSelectionLength, setEditorSelectionLength] = useState<number>(0);
  // 重写/重新生成完成后的新旧对比状态（保留新版或一键回退原稿）
  const [rewriteDiff, setRewriteDiff] = useState<ChapterRewriteDiff | null>(null);
  const [rewriteDiffReverting, setRewriteDiffReverting] = useState(false);
  const [diffViewMode, setDiffViewMode] = useState<'changes' | 'all'>('changes');
  const completedRewriteDiffByChapterRef = useRef<Record<string, ChapterRewriteDiff>>({});
  const lastStreamSyncRef = useRef<{
    chapterId: string;
    content: string;
    latestVersionId: string | null;
  } | null>(null);
  const [showPlaceholderMenu, setShowPlaceholderMenu] = useState(false);
  const [placeholderMenuTab, setPlaceholderMenuTab] = useState<'company' | 'cert'>('company');
  // 手机端目录行“更多操作”菜单里选了重命名 / 添加子章节：菜单关闭后把焦点交给新出现的章节名输入框
  const outlineMenuFocusEditRef = useRef(false);
  const [showBatchSettings, setShowBatchSettings] = useState(false);
  const [chapterSidebarCollapsed, setChapterSidebarCollapsed] = useState(false);
  const [mobileChapterDrawerOpen, setMobileChapterDrawerOpen] = useState(false);
  const [collapsedOutlineIds, setCollapsedOutlineIds] = useState<Record<string, boolean>>({});
  const outlineSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // 选区改写 / 一键量化精修对比预览状态
  const [expandMode, setExpandMode] = useState<ChapterExpandMode>('rewrite');
  const [expandLoading, setExpandLoading] = useState(false);
  const [expandApplying, setExpandApplying] = useState(false);
  const [expandPreview, setExpandPreview] = useState<ChapterExpandData | null>(null);
  const [expandSelectionRange, setExpandSelectionRange] = useState<{ start: number; end: number } | null>(null);
  const [expandTaskId, setExpandTaskId] = useState<string | null>(null);
  const [expandTaskChapterId, setExpandTaskChapterId] = useState<string | null>(null);
  const [expandProgress, setExpandProgress] = useState<{
    progress: number;
    message: string;
    elapsed: number;
    mode: string;
  } | null>(null);
  const expandPollTokenRef = useRef(0);
  const completedExpandByChapterRef = useRef<
    Record<
      string,
      {
        preview: ChapterExpandData;
        selectionRange: { start: number; end: number } | null;
        mode?: ChapterExpandMode;
      }
    >
  >({});
  const [chapterLint, setChapterLint] = useState<Record<string, unknown> | null>(null);

  // 全流程自动生成（流水线）
  const [showPipelinePanel, setShowPipelinePanel] = useState(false);
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineTaskId, setPipelineTaskId] = useState<string | null>(null);
  const [pipelineSkipGates, setPipelineSkipGates] = useState(true);
  const [pipelineProgress, setPipelineProgress] = useState<{ progress: number; message: string; status: string } | null>(null);
  const [pipelineGates, setPipelineGates] = useState<GateInfo[]>([]);
  const [pipelineGateNotes, setPipelineGateNotes] = useState<Record<string, string>>({});
  const [pipelineResumeStage, setPipelineResumeStage] = useState<string | null>(null);
  const [pipelineMsg, setPipelineMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  // 正在批准 / 重置的审核阶段（'__all__' 表示全部重置），用于禁用审核按钮防重复提交
  const [pipelineGateBusy, setPipelineGateBusy] = useState<string | null>(null);
  const pipelineRunTokenRef = useRef(0);
  const [contentDirty, setContentDirty] = useState(false);
  const contentDirtyRef = useRef(contentDirty);
  contentDirtyRef.current = contentDirty;
  const [supplementDirty, setSupplementDirty] = useState(false);
  const [manualEditMode, setManualEditMode] = useState(false);
  const [chapterSaving, setChapterSaving] = useState(false);
  const [supplementSaving, setSupplementSaving] = useState(false);
  const [chapterSaveMsg, setChapterSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [revisionInstruction, setRevisionInstruction] = useState<string>('');
  const [revisionHistory, setRevisionHistory] = useState<RevisionHistoryItem[]>([]);
  const [chapterVersions, setChapterVersions] = useState<ChapterVersionItem[]>([]);
  const [applyRevisionHistory, setApplyRevisionHistory] = useState<boolean>(
    () => usePreferencesStore.getState().defaultApplyRevisionHistory,
  );
  const [previewVersionId, setPreviewVersionId] = useState<string | null>(null);
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
  const [revisionBusy, setRevisionBusy] = useState<boolean>(false);
  const [contentCopied, setContentCopied] = useState(false);

  // Streaming & Async Batch Generation (decoupled from currently viewed chapter)
  const [activeChapterTasks, setActiveChapterTasks] = useState<Record<string, string>>({});
  const activeChapterTasksRef = useRef<Record<string, string>>({});
  const [activeSseChapterId, setActiveSseChapterId] = useState<string | null>(null);
  const activeSseChapterIdRef = useRef<string | null>(null);
  const [streamProgressMessage, setStreamProgressMessage] = useState<string>('');
  const globalActiveTasks = useTaskStore((s) => s.activeTasks);
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const selectedChapterIdRef = useRef(selectedChapterId);
  selectedChapterIdRef.current = selectedChapterId;
  const streamAbortRef = useRef<AbortController | null>(null);
  const projectSeqRef = useRef(0);
  const outlinePollTokenRef = useRef(0);
  const batchPollTokenRef = useRef(0);
  const chapterLoadSeqRef = useRef(0);
  const expandSeqRef = useRef(0);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchStopping, setBatchStopping] = useState(false);
  const [batchTaskId, setBatchTaskId] = useState<string | null>(null);
  const batchTaskIdRef = useRef<string | null>(null);
  const [batchCurrentChapterId, setBatchCurrentChapterId] = useState<string | null>(null);
  const [batchActiveChapters, setBatchActiveChapters] = useState<BatchActiveChapterItem[]>([]);
  const [batchProgress, setBatchProgress] = useState<{
    index: number;
    completed: number;
    total: number;
    title: string;
    progress: number;
    concurrency?: number;
    message?: string;
  } | null>(null);
  const preferredChapterIdRef = useRef<string>('');
  const snapshotHydratedProjectRef = useRef<string>('');
  const restoredExpandRef = useRef<{
    chapterId: string;
    preview: ChapterExpandData | null;
    selectionRange: { start: number; end: number } | null;
    mode?: ChapterExpandMode;
  } | null>(null);
  const manualEditorRef = useRef<HTMLTextAreaElement | null>(null);

  const batchActiveChapterMap = useMemo(() => {
    const map = new Map<string, BatchActiveChapterItem>();
    for (const item of batchActiveChapters) {
      if (item.chapter_id) {
        map.set(item.chapter_id, item);
      }
    }
    return map;
  }, [batchActiveChapters]);

  const syncActiveChapterTasks = useCallback(
    (
      updater:
        | Record<string, string>
        | ((prev: Record<string, string>) => Record<string, string>),
    ) => {
      const next =
        typeof updater === 'function' ? updater(activeChapterTasksRef.current) : updater;
      activeChapterTasksRef.current = next;
      setActiveChapterTasks(next);
    },
    [],
  );

  const hasActiveChapterTasks = Object.keys(activeChapterTasks).length > 0;
  const isSelectedChapterStreaming = Boolean(
    selectedChapterId &&
      (selectedChapterId in activeChapterTasks || activeSseChapterId === selectedChapterId),
  );
  const selectedChapterTaskProgressMsg = useMemo(() => {
    if (!selectedChapterId || !isSelectedChapterStreaming) return '';
    const directMsg = streamProgressMessage.trim();
    const targetTaskId = activeChapterTasks[selectedChapterId];
    const matchedTask = globalActiveTasks.find(
      (t) =>
        t.task_type === 'chapter_gen' &&
        ((targetTaskId && t.task_id === targetTaskId) ||
          String(t.meta?.chapter_id || '') === selectedChapterId),
    );
    const taskMsg = String(matchedTask?.progress_message || '').trim();
    if (directMsg && directMsg !== '正在生成章节正文...') return directMsg;
    if (taskMsg && taskMsg !== '正在生成章节正文...') return taskMsg;
    return directMsg || taskMsg;
  }, [
    selectedChapterId,
    isSelectedChapterStreaming,
    streamProgressMessage,
    activeChapterTasks,
    globalActiveTasks,
  ]);
  const selectedBatchActiveChapter = useMemo(
    () =>
      selectedChapterId && batchRunning
        ? batchActiveChapterMap.get(selectedChapterId) || null
        : null,
    [selectedChapterId, batchRunning, batchActiveChapterMap],
  );
  // 区分正文并发生成阶段（阻断编辑）与配图后台阶段（正文已落库可读/可复制/可编辑，仅展示温和状态条）
  const isSelectedChapterBatchGenerating = Boolean(
    selectedChapterId &&
      batchRunning &&
      (selectedBatchActiveChapter
        ? selectedBatchActiveChapter.phase !== 'illustration'
        : batchCurrentChapterId === selectedChapterId && !batchActiveChapterMap.has(selectedChapterId)),
  );
  const isSelectedChapterBatchIllustrating = Boolean(
    selectedChapterId &&
      batchRunning &&
      selectedBatchActiveChapter?.phase === 'illustration',
  );
  const isCurrentChapterStreaming =
    isSelectedChapterStreaming || isSelectedChapterBatchGenerating;

  // AI Illustration Controls（通用偏好持久化至 localStorage + pageSnapshots；单章任务/提示词/结果/历史严格按 chapterId 分桶防串章）
  const initialIllustrationPrefsRef = useRef<AiIllustrationPrefs | null>(null);
  if (initialIllustrationPrefsRef.current === null) {
    initialIllustrationPrefsRef.current = readAiIllustrationPrefs();
  }
  const currentAiImageKey = selectedChapterId || '__project__';
  const [aiImagePromptsByChapter, setAiImagePromptsByChapter] = useState<Record<string, string>>({});
  const aiImagePromptsByChapterRef = useRef<Record<string, string>>({});
  aiImagePromptsByChapterRef.current = aiImagePromptsByChapter;
  const aiImagePrompt = aiImagePromptsByChapter[currentAiImageKey] ?? '';
  const setAiImagePrompt = useCallback(
    (nextPrompt: string) => {
      const key = selectedChapterIdRef.current || '__project__';
      setAiImagePromptsByChapter((prev) => ({ ...prev, [key]: nextPrompt }));
    },
    [],
  );
  const [aiImageProvider, setAiImageProvider] = useState(
    () => initialIllustrationPrefsRef.current?.provider || '',
  );
  const [aiImageProviders, setAiImageProviders] = useState<AiImageProviderItem[]>([]);
  const [aiImageActiveBinding, setAiImageActiveBinding] = useState<AiImageActiveBinding | null>(null);
  const [aiImageProvidersLoading, setAiImageProvidersLoading] = useState(false);
  const aiImageDefaultsSyncedRef = useRef(false);
  const [aiImageSize, setAiImageSize] = useState(
    () => usePreferencesStore.getState().defaultIllustrationSize || 'landscape_16_9',
  );
  const [aiImageTasksByChapter, setAiImageTasksByChapter] = useState<
    Record<string, { taskId: string; progress: number; message: string; elapsed: number; prompt: string }>
  >({});
  const aiImageTasksByChapterRef = useRef<
    Record<string, { taskId: string; progress: number; message: string; elapsed: number; prompt: string }>
  >({});
  const syncAiImageTasksByChapter = useCallback(
    (
      updater:
        | Record<string, { taskId: string; progress: number; message: string; elapsed: number; prompt: string }>
        | ((
            prev: Record<
              string,
              { taskId: string; progress: number; message: string; elapsed: number; prompt: string }
            >,
          ) => Record<
            string,
            { taskId: string; progress: number; message: string; elapsed: number; prompt: string }
          >),
    ) => {
      const next =
        typeof updater === 'function' ? updater(aiImageTasksByChapterRef.current) : updater;
      aiImageTasksByChapterRef.current = next;
      setAiImageTasksByChapter(next);
    },
    [],
  );
  const [aiImageSyncPendingByChapter, setAiImageSyncPendingByChapter] = useState<
    Record<string, boolean>
  >({});
  const aiImageSyncPendingByChapterRef = useRef<Record<string, boolean>>({});
  const setChapterAiImageSyncPending = useCallback((key: string, pending: boolean) => {
    const prev = aiImageSyncPendingByChapterRef.current;
    if (pending) {
      const next = { ...prev, [key]: true };
      aiImageSyncPendingByChapterRef.current = next;
      setAiImageSyncPendingByChapter(next);
    } else if (key in prev) {
      const next = { ...prev };
      delete next[key];
      aiImageSyncPendingByChapterRef.current = next;
      setAiImageSyncPendingByChapter(next);
    }
  }, []);
  const aiImagePollTokensRef = useRef<Record<string, number>>({});
  const aiImageSessionGenRef = useRef(0);
  const [aiImageResultByChapter, setAiImageResultByChapter] = useState<Record<string, string>>({});
  // 已生成但未能保存到章节的配图地址（按章节分桶），用于提示「未保存」并提供重试
  const [aiImageUnsavedUrlByChapter, setAiImageUnsavedUrlByChapter] = useState<Record<string, string>>({});
  const [aiImageHistoryByChapter, setAiImageHistoryByChapter] = useState<
    Record<string, Array<{ prompt: string; url: string; timestamp: number }>>
  >({});
  // D1: 后端磁盘持久化的配图多版本历史、微调重绘意见、移除/回退操作态
  const [illustrationVersionsByChapter, setIllustrationVersionsByChapter] = useState<
    Record<string, ChapterIllustrationVersionItem[]>
  >({});
  const [illustrationVersionsLoading, setIllustrationVersionsLoading] = useState(false);
  const [illustrationRemoving, setIllustrationRemoving] = useState(false);
  const [illustrationRestoringVersionId, setIllustrationRestoringVersionId] = useState<string | null>(null);
  const [aiImageRefinementByChapter, setAiImageRefinementByChapter] = useState<Record<string, string>>({});
  const aiImageRefinement = aiImageRefinementByChapter[currentAiImageKey] ?? '';
  const setAiImageRefinement = useCallback((nextText: string) => {
    const key = selectedChapterIdRef.current || '__project__';
    setAiImageRefinementByChapter((prev) => ({ ...prev, [key]: nextText }));
  }, []);
  const chapterIllustrationVersions = selectedChapterId
    ? (illustrationVersionsByChapter[selectedChapterId] || [])
    : [];
  const currentAiImageTask = aiImageTasksByChapter[currentAiImageKey] || null;
  const aiImageLoading = Boolean(
    currentAiImageTask || aiImageSyncPendingByChapter[currentAiImageKey],
  );
  const aiImageProgress = currentAiImageTask
    ? {
        progress: currentAiImageTask.progress,
        message: currentAiImageTask.message,
        elapsed: currentAiImageTask.elapsed,
      }
    : null;
  const aiImageResult = aiImageResultByChapter[currentAiImageKey] || '';
  const aiImageHistory = aiImageHistoryByChapter[currentAiImageKey] || [];
  const [enableIllustration, setEnableIllustration] = useState(
    () => usePreferencesStore.getState().defaultEnableIllustration,
  );
  const [removeWatermark, setRemoveWatermark] = useState(
    () => usePreferencesStore.getState().defaultRemoveWatermark,
  );

  // 出错时把错误条滚动到可见位置（错误条就近渲染在目录卡或章节工作台内）
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => {
      errorBarRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [error]);

  // 覆盖率补齐结果提示与页面其他成功提示一致，4 秒后自动消失，避免过期结论常驻
  useEffect(() => {
    if (!coverageFeedbackMsg) return;
    const timer = window.setTimeout(() => setCoverageFeedbackMsg(''), 4000);
    return () => window.clearTimeout(timer);
  }, [coverageFeedbackMsg]);

  // 持久化 AI 配图开关与参数偏好，切页/刷新不丢失
  useEffect(() => {
    writeAiIllustrationPrefs({
      enableIllustration,
      provider: aiImageProvider,
      imageSize: aiImageSize,
      removeWatermark,
    });
  }, [enableIllustration, aiImageProvider, aiImageSize, removeWatermark]);

  const aiImageStatus = useMemo(() => {
    const activeSummary =
      aiImageActiveBinding && aiImageActiveBinding.provider_id
        ? `${aiImageActiveBinding.provider_name || aiImageActiveBinding.provider_id}${
            aiImageActiveBinding.model ? ` · ${aiImageActiveBinding.model}` : ''
          }`
        : '未配置 AI 配图';
    const selectedProviderInfo = aiImageProvider
      ? aiImageProviders.find((p) => p.id === aiImageProvider) || null
      : null;
    const effectiveConfigured = aiImageProvider
      ? Boolean(selectedProviderInfo?.configured)
      : Boolean(aiImageActiveBinding?.provider_id && aiImageActiveBinding?.configured);
    return { activeSummary, selectedProviderInfo, effectiveConfigured };
  }, [aiImageActiveBinding, aiImageProvider, aiImageProviders]);

  const sectionScoreMap = useMemo(() => buildSectionScoreMap(scoreCoverage), [scoreCoverage]);
  const liveCoverageMetrics = useMemo(() => {
    if (!scoreCoverage) return null;
    const cData =
      scoreCoverage.data && typeof scoreCoverage.data === 'object' && !Array.isArray(scoreCoverage.data)
        ? (scoreCoverage.data as Record<string, unknown>)
        : scoreCoverage;
    const coveredRaw = asRecordList(cData.covered_detail);
    const uncoveredRaw = asRecordList(cData.uncovered_detail);
    const hasAnyMeta =
      (cData.coverage_rate !== undefined && cData.coverage_rate !== null) ||
      coveredRaw.length > 0 ||
      uncoveredRaw.length > 0 ||
      Number(cData.total_items ?? 0) > 0;
    if (!hasAnyMeta) return null;
    return computeScoreCoverageViewMetrics(cData, coveredRaw.length, uncoveredRaw.length);
  }, [scoreCoverage]);

  // C4 大纲根节点 coverage（未映射评分项 / ★条款 / 缺失格式锚点）；大纲已手动调整时隐藏过期提醒
  const outlineRootCoverage = useMemo<OutlineCoverageSummary | null>(() => {
    if (outlineCoverageStale || outlineDirty) return null;
    if (!outlineResult || typeof outlineResult !== 'object') return null;
    const root = outlineResult as Record<string, unknown>;
    const innerOutline =
      root.outline && typeof root.outline === 'object' && !Array.isArray(root.outline)
        ? (root.outline as Record<string, unknown>)
        : root;
    const cov =
      innerOutline.coverage && typeof innerOutline.coverage === 'object'
        ? (innerOutline.coverage as OutlineCoverageSummary)
        : root.coverage && typeof root.coverage === 'object'
          ? (root.coverage as OutlineCoverageSummary)
          : null;
    if (!cov) return null;
    const hasAny =
      (Array.isArray(cov.unmapped_sp) && cov.unmapped_sp.length > 0) ||
      (Array.isArray(cov.unmapped_req) && cov.unmapped_req.length > 0) ||
      (Array.isArray(cov.format_missing) && cov.format_missing.length > 0);
    return hasAny ? cov : null;
  }, [outlineResult, outlineCoverageStale, outlineDirty]);

  const completedChaptersCount = useMemo(
    () => chapters.filter((c) => isChapterCompleted(c.status)).length,
    [chapters],
  );
  const totalGeneratedWords = useMemo(
    () => chapters.reduce((sum, c) => sum + (c.word_count || 0), 0),
    [chapters],
  );
  const selectedChapter = useMemo(
    () => chapters.find((c) => c.id === selectedChapterId) || null,
    [chapters, selectedChapterId],
  );
  const activeSubsection = useMemo(
    () =>
      selectedSubsectionId
        ? chapterSubsections.find((s) => s.sub_node_id === selectedSubsectionId) || null
        : null,
    [selectedSubsectionId, chapterSubsections],
  );
  const getSidebarSubsectionsForChapter = useCallback(
    (ch: ChapterWithSubsections): ChapterSubsectionSummary[] => {
      if (ch.id === selectedChapterId && chapterSubsections.length > 0) {
        return chapterSubsections;
      }
      if (Array.isArray(ch.subsections) && ch.subsections.length > 0) {
        return ch.subsections;
      }
      const mappedNodeId = ch.node_id || chapterNodeIdMapRef.current[ch.id] || '';
      const matchedOutline =
        (mappedNodeId ? outlineNodes.find((n) => n.id === mappedNodeId) : undefined) ||
        outlineNodes.find((n) => n.title.trim() === ch.title.trim());
      if (matchedOutline && Array.isArray(matchedOutline.children) && matchedOutline.children.length > 0) {
        const parsed = parseChapterSubsections('', matchedOutline);
        return parsed.subsections;
      }
      return [];
    },
    [selectedChapterId, chapterSubsections, outlineNodes],
  );
  const selectedChapterSubsections = useMemo<ChapterSubsectionSummary[]>(() => {
    if (chapterSubsections.length > 0) return chapterSubsections;
    if (selectedChapter) return getSidebarSubsectionsForChapter(selectedChapter);
    return [];
  }, [chapterSubsections, selectedChapter, getSidebarSubsectionsForChapter]);
  const getOutlineNodeForChapter = useCallback(
    (ch: ChapterWithSubsections | null | undefined): OutlineNode | null => {
      if (!ch) return null;
      const mappedNodeId = ch.node_id || chapterNodeIdMapRef.current[ch.id] || '';
      return (
        (mappedNodeId ? outlineNodes.find((n) => n.id === mappedNodeId) : undefined) ||
        outlineNodes.find((n) => n.title.trim() === ch.title.trim()) ||
        null
      );
    },
    [outlineNodes],
  );
  const validTargetSubNodeIds = useMemo(() => {
    if (selectedTargetSubNodeIds.length === 0) return [];
    if (selectedChapterSubsections.length === 0) return selectedTargetSubNodeIds;
    const validSet = new Set(selectedChapterSubsections.map((s) => s.sub_node_id));
    return selectedTargetSubNodeIds.filter((id) => validSet.has(id));
  }, [selectedTargetSubNodeIds, selectedChapterSubsections]);
  const validTargetSubNodeSet = useMemo(
    () => new Set(validTargetSubNodeIds),
    [validTargetSubNodeIds],
  );

  const setAssistantContext = useAssistantContextStore((s) => s.setAssistantContext);
  const resetAssistantContext = useAssistantContextStore((s) => s.resetAssistantContext);
  const assistantLiveOutlineNodes = useMemo(
    () => serializeOutlineNodesForAssistant(outlineNodes),
    [outlineNodes],
  );

  useEffect(() => {
    if (isSelectedChapterStreaming) return;
    setAssistantContext({
      projectId: selectedProjectId,
      stage: activeSection === 'generate' ? 'content' : 'outline',
      hasInterpretResult: Boolean(currentProjectWorkflow?.interpret_completed),
      parsedDocCount: currentProjectWorkflow?.has_parsed_doc ? 1 : 0,
      activeChapterId: activeSection === 'generate' ? selectedChapterId : '',
      activeChapterTitle: activeSection === 'generate' ? selectedChapter?.title || '' : '',
      liveOutlineNodes: assistantLiveOutlineNodes,
      liveChapterContent: activeSection === 'generate' ? streamContent : '',
      selectedSubNodeIds: activeSection === 'generate' ? validTargetSubNodeIds : [],
      chapterSupplement: activeSection === 'generate' ? chapterSupplement : '',
    });
  }, [
    isSelectedChapterStreaming,
    selectedProjectId,
    activeSection,
    currentProjectWorkflow?.interpret_completed,
    currentProjectWorkflow?.has_parsed_doc,
    selectedChapterId,
    selectedChapter?.title,
    assistantLiveOutlineNodes,
    streamContent,
    validTargetSubNodeIds,
    chapterSupplement,
    setAssistantContext,
  ]);

  useEffect(() => {
    return () => {
      resetAssistantContext();
    };
  }, [resetAssistantContext]);

  // Unmount cleanup（仅释放本地轮询与本地 SSE 读流，绝不取消后台任务）
  useEffect(() => {
    return () => {
      projectSeqRef.current += 1;
      outlinePollTokenRef.current += 1;
      batchPollTokenRef.current += 1;
      structurePollTokenRef.current += 1;
      expandPollTokenRef.current += 1;
      aiImageSessionGenRef.current += 1;
      aiImagePollTokensRef.current = {};
      coverageSeqRef.current += 1;
      coveragePollTokenRef.current += 1;
      coverageTaskIdRef.current = null;
      chaptersReqSeqRef.current += 1;
      chapterLoadSeqRef.current += 1;
      expandSeqRef.current += 1;
      pipelineRunTokenRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      activeSseChapterIdRef.current = null;
    };
  }, []);

  const loadAiImageProviders = useCallback(async () => {
    setAiImageProvidersLoading(true);
    try {
      const res = await aiImageApi.listProviders();
      const list = Array.isArray(res.data?.providers) ? res.data.providers : [];
      const active = res.data?.active_binding || null;
      setAiImageProviders(list);
      setAiImageActiveBinding(active);
      if (!aiImageDefaultsSyncedRef.current && active) {
        aiImageDefaultsSyncedRef.current = true;
        const savedPrefs = initialIllustrationPrefsRef.current;
        const hasCustomRuntimePrefs = usePreferencesStore.getState().updatedAt > 0;
        if (active.default_size && !hasCustomRuntimePrefs && !savedPrefs?.imageSize) {
          setAiImageSize(active.default_size);
        }
        if (
          typeof active.remove_watermark === 'boolean' &&
          !hasCustomRuntimePrefs &&
          typeof savedPrefs?.removeWatermark !== 'boolean'
        ) {
          setRemoveWatermark(active.remove_watermark);
        }
      }
      setAiImageProvider((prev) => {
        if (!prev) return '';
        return list.some((p) => p.id === prev) ? prev : '';
      });
    } catch (e) {
      console.error('加载 AI 配图供应商失败', e);
    } finally {
      setAiImageProvidersLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAiImageProviders();
  }, [loadAiImageProviders]);

  useEffect(() => {
    if (activeSection === 'generate') {
      void loadAiImageProviders();
    }
  }, [activeSection, loadAiImageProviders]);

  const loadPipelineGates = useCallback(async (projectId: string) => {
    if (!projectId) return;
    const reqSeq = projectSeqRef.current;
    try {
      const res = await generateApi.getPipelineGates(projectId);
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      const rawGates = res.data?.gates;
      if (Array.isArray(rawGates)) {
        setPipelineGates(rawGates);
      }
    } catch {
      // 若流水线阶段确认尚未初始化则忽略
    }
  }, []);

  const loadChapters = useCallback(async (projectId: string) => {
    if (!projectId) return;
    const reqSeq = projectSeqRef.current;
    const chReqSeq = ++chaptersReqSeqRef.current;
    setChaptersLoading(true);
    setChaptersError('');
    try {
      const res = await generateApi.listChapters(projectId);
      if (
        reqSeq !== projectSeqRef.current ||
        chReqSeq !== chaptersReqSeqRef.current ||
        selectedProjectIdRef.current !== projectId
      ) {
        return;
      }
      const list = res.data?.chapters || [];
      setChapters(list);
      setChaptersError('');
      setChaptersLoadedProjectId(projectId);
      setSelectedChapterId((prev) => {
        if (prev && list.some((c) => c.id === prev)) return prev;
        const preferred = preferredChapterIdRef.current;
        if (preferred && list.some((c) => c.id === preferred)) {
          preferredChapterIdRef.current = '';
          return preferred;
        }
        return list[0]?.id || '';
      });
      if (
        list.length === 0 &&
        !batchTaskIdRef.current &&
        Object.keys(activeChapterTasksRef.current).length === 0
      ) {
        setActiveSection((prev) => (prev === 'generate' ? 'outline' : prev));
      }
      setChaptersLoading(false);
      await refreshProjects().catch(() => undefined);
    } catch (e) {
      if (
        reqSeq !== projectSeqRef.current ||
        chReqSeq !== chaptersReqSeqRef.current ||
        selectedProjectIdRef.current !== projectId
      ) {
        return;
      }
      console.error('加载章节列表失败', e);
      setChaptersError(getApiErrorMessage(e, '加载章节列表失败'));
      setChaptersLoadedProjectId(projectId);
      setChaptersLoading(false);
    }
  }, [refreshProjects]);

  const clearOutlineResultCoverage = useCallback(() => {
    setOutlineResult((prev) => {
      if (!prev || typeof prev !== 'object') return prev;
      const next: Record<string, unknown> = { ...prev };
      delete next.coverage;
      if (next.outline && typeof next.outline === 'object' && !Array.isArray(next.outline)) {
        const nextOutline = { ...(next.outline as Record<string, unknown>) };
        delete nextOutline.coverage;
        next.outline = nextOutline;
      }
      if (next.data && typeof next.data === 'object' && !Array.isArray(next.data)) {
        const nextData = { ...(next.data as Record<string, unknown>) };
        delete nextData.coverage;
        if (nextData.outline && typeof nextData.outline === 'object' && !Array.isArray(nextData.outline)) {
          const innerOutline = { ...(nextData.outline as Record<string, unknown>) };
          delete innerOutline.coverage;
          nextData.outline = innerOutline;
        }
        next.data = nextData;
      }
      return next;
    });
  }, []);

  const allocateOutlineNodeId = useCallback((prefix: string, currentNodes?: OutlineNode[]): string => {
    const used = usedOutlineNodeIdsRef.current;
    for (const oldNid of Object.values(chapterNodeIdMapRef.current)) {
      const cleaned = oldNid.trim();
      if (cleaned) used.add(cleaned);
    }
    if (currentNodes && currentNodes.length > 0) {
      collectOutlineNodeIds(currentNodes, used);
    }
    return generateUniqueOutlineNodeId(prefix, used);
  }, []);

  const refreshChapterNodeIdMap = useCallback(
    async (
      projectId: string,
      expectedSeq: number,
      options?: { syncPersistedNodes?: boolean },
    ): Promise<OutlineNode[] | null> => {
      if (!projectId) return null;
      try {
        const res = await generateApi.getOutline(projectId);
        if (expectedSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return null;
        const rawScoreMapping = (res.data as { score_mapping?: Record<string, unknown> })?.score_mapping;
        const chaptersMeta =
          rawScoreMapping &&
          typeof rawScoreMapping === 'object' &&
          rawScoreMapping.chapters &&
          typeof rawScoreMapping.chapters === 'object' &&
          !Array.isArray(rawScoreMapping.chapters)
            ? (rawScoreMapping.chapters as Record<string, { node_id?: unknown }>)
            : null;
        if (chaptersMeta) {
          const nextMap: Record<string, string> = {};
          for (const [cid, meta] of Object.entries(chaptersMeta)) {
            const nid = normalizeRawOutlineNodeId(meta?.node_id);
            if (nid) {
              nextMap[cid] = nid;
              usedOutlineNodeIdsRef.current.add(nid);
            }
          }
          chapterNodeIdMapRef.current = nextMap;
        }
        if (
          options?.syncPersistedNodes &&
          !outlineDirtyRef.current &&
          !editingNodeRef.current &&
          res.data?.has_outline &&
          res.data.outline
        ) {
          const persistedOutline = res.data.outline as unknown;
          const rawNodes = Array.isArray(persistedOutline)
            ? (persistedOutline as OutlineNode[])
            : persistedOutline && typeof persistedOutline === 'object'
              ? (((persistedOutline as Record<string, unknown>).chapters ||
                  (persistedOutline as Record<string, unknown>).sections ||
                  []) as OutlineNode[])
              : [];
          if (rawNodes.length > 0) {
            const nextSyntheticIds = new Set<string>();
            const normalized = normalizeOutlineNodes(rawNodes, 'ol', 1, nextSyntheticIds);
            syntheticOutlineNodeIdsRef.current = nextSyntheticIds;
            collectOutlineNodeIds(normalized, usedOutlineNodeIdsRef.current);
            setOutlineNodes(normalized);
            return normalized;
          }
        }
        return null;
      } catch {
        // 忽略静默元信息刷新失败
        return null;
      }
    },
    [],
  );

  const pollScoreCoverageTask = useCallback(
    async (
      projectId: string,
      taskId: string,
      expectedProjSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
      options?: { silentNoMatrix?: boolean; throwOnError?: boolean },
    ): Promise<Record<string, unknown> | null> => {
      if (!projectId || !taskId) return null;
      const pollToken = ++coveragePollTokenRef.current;
      const isStale = () =>
        coveragePollTokenRef.current !== pollToken ||
        expectedProjSeq !== projectSeqRef.current ||
        selectedProjectIdRef.current !== projectId;

      const toPct = (raw: unknown): number => {
        const n = Number(raw ?? 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
      };
      const defaultMsg = 'AI 语义核对中，正在对照招标评分细则逐项核对目录漏项...';

      coverageTaskIdRef.current = taskId;
      setCoverageTaskId(taskId);
      setCoverageStatus('loading');
      setCoverageInfoMsg('');
      setCoverageProgress({
        progress: Math.max(8, toPct(initialTask?.progress)),
        message: String(initialTask?.progress_message || defaultMsg),
        elapsed: Math.max(0, Math.round(Number(initialTask?.elapsed_seconds || 0))),
      });
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'score_coverage_check',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.08,
        progress_message: initialTask?.progress_message || defaultMsg,
        meta: initialTask?.meta,
      });

      for (let i = 0; i < 240; i++) {
        if (isStale()) return null;
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 1200));
          if (isStale()) return null;
        }
        let task: BackgroundTaskResponse;
        try {
          const res = await tasksApi.get(taskId);
          if (isStale()) return null;
          task = res.data;
        } catch (pollErr: unknown) {
          if (isStale()) return null;
          const status = (pollErr as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            useTaskStore.getState().markTaskConsumed(taskId);
            coverageTaskIdRef.current = null;
            setCoverageTaskId(null);
            setCoverageProgress(null);
            setCoverageStatus(scoreCoverageRef.current ? 'ready' : 'idle');
            return null;
          }
          // 瞬时轮询网络异常继续重试
          continue;
        }

        setCoverageProgress({
          progress: Math.max(8, toPct(task.progress)),
          message: String(task.progress_message || defaultMsg),
          elapsed: Math.max(0, Math.round(Number(task.elapsed_seconds || 0))),
        });

        if (task.status === 'completed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          coverageTaskIdRef.current = null;
          setCoverageTaskId(null);
          setCoverageProgress(null);

          const rawResult = task.result;
          if (
            rawResult &&
            typeof rawResult === 'object' &&
            !Array.isArray(rawResult) &&
            (rawResult as { success?: boolean }).success === false
          ) {
            const msg = String((rawResult as { error?: unknown }).error || '覆盖率诊断失败');
            if (msg.includes('评分矩阵') || msg.includes('评分细则') || msg.includes('招标解读')) {
              setScoreCoverage(null);
              setCoverageStatus('no_matrix');
              setCoverageInfoMsg(msg);
            } else {
              setCoverageStatus('error');
              setCoverageInfoMsg(msg);
            }
            if (options?.throwOnError) {
              throw new Error(msg);
            }
            return null;
          }

          const resultObj =
            rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
              ? (rawResult as Record<string, unknown>)
              : null;
          const payload =
            resultObj &&
            resultObj.data &&
            typeof resultObj.data === 'object' &&
            !Array.isArray(resultObj.data)
              ? (resultObj.data as Record<string, unknown>)
              : resultObj;
          if (!payload) {
            const emptyMsg = '评分项核对返回结果为空，请重试';
            setCoverageStatus('error');
            setCoverageInfoMsg(emptyMsg);
            if (options?.throwOnError) {
              throw new Error(emptyMsg);
            }
            return null;
          }
          setScoreCoverage(payload);
          setCoverageStatus('ready');
          setCoverageInfoMsg('');
          setOutlineCoverageStale(false);
          if (task.meta?.auto_save && !options?.throwOnError) {
            void loadChapters(projectId);
          }
          return payload;
        }

        if (task.status === 'failed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          coverageTaskIdRef.current = null;
          setCoverageTaskId(null);
          setCoverageProgress(null);
          const msg = String(task.error || '评分项 AI 核对失败，请重试');
          const isExplicitMissingMatrix =
            msg.includes('评分矩阵') ||
            msg.includes('评分细则') ||
            msg.includes('招标解读');
          if (isExplicitMissingMatrix || (msg.includes('400') && options?.silentNoMatrix)) {
            setScoreCoverage(null);
            setCoverageStatus('no_matrix');
            setCoverageInfoMsg(
              isExplicitMissingMatrix
                ? msg
                : '当前项目尚未在「Step 1 招标解读」中提取到评分细则，完成解读后可在此使用 AI 核对目录漏项。',
            );
          } else {
            setCoverageStatus('error');
            setCoverageInfoMsg(msg);
          }
          if (options?.throwOnError) {
            throw new Error(msg);
          }
          return null;
        }

        if (task.status === 'cancelled') {
          useTaskStore.getState().markTaskConsumed(taskId);
          coverageTaskIdRef.current = null;
          setCoverageTaskId(null);
          setCoverageProgress(null);
          setCoverageInfoMsg('');
          setCoverageStatus(scoreCoverageRef.current ? 'ready' : 'idle');
          return null;
        }
      }

      if (!isStale()) {
        coverageTaskIdRef.current = null;
        setCoverageTaskId(null);
        setCoverageProgress(null);
        const timeoutMsg = '评分项 AI 核对等待超时，请稍后刷新查看或重试。';
        setCoverageStatus('error');
        setCoverageInfoMsg(timeoutMsg);
        if (options?.throwOnError) {
          throw new Error(timeoutMsg);
        }
      }
      return null;
    },
    [loadChapters],
  );

  const handleCancelCoverageTask = useCallback(async () => {
    const tid = coverageTaskIdRef.current || coverageTaskId;
    coveragePollTokenRef.current += 1;
    coverageSeqRef.current += 1;
    coverageTaskIdRef.current = null;
    setCoverageTaskId(null);
    setCoverageProgress(null);
    setCoverageInfoMsg('');
    setCoverageStatus(scoreCoverageRef.current ? 'ready' : 'idle');
    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }
  }, [coverageTaskId]);

  const evaluateCoverage = useCallback(
    async (
      projectId: string,
      nodes?: OutlineNode[],
      autoSave: boolean = false,
      silentNoMatrix: boolean = true,
      throwOnError: boolean = false,
      useAi: boolean = false,
    ): Promise<Record<string, unknown> | null> => {
      if (!projectId) return null;
      const projSeq = projectSeqRef.current;
      const reqSeq = ++coverageSeqRef.current;
      setCoverageStatus('loading');
      setCoverageInfoMsg('');
      setCoverageProgress({
        progress: 8,
        message: 'AI 语义核对中，正在对照招标评分细则逐项核对目录漏项...',
        elapsed: 0,
      });
      try {
        const res = await generateApi.evaluateScoreCoverage(
          projectId,
          nodes && nodes.length > 0 ? nodes : undefined,
          autoSave,
          useAi,
          { asyncMode: true },
        );
        if (
          reqSeq !== coverageSeqRef.current ||
          projSeq !== projectSeqRef.current ||
          selectedProjectIdRef.current !== projectId
        ) {
          return null;
        }
        const resObj =
          res.data && typeof res.data === 'object' && !Array.isArray(res.data)
            ? (res.data as Record<string, unknown>)
            : null;
        const taskId =
          typeof resObj?.task_id === 'string' && resObj.task_id.trim()
            ? resObj.task_id.trim()
            : '';
        if (taskId) {
          return await pollScoreCoverageTask(
            projectId,
            taskId,
            projSeq,
            {
              task_id: taskId,
              task_type:
                typeof resObj?.task_type === 'string'
                  ? resObj.task_type
                  : 'score_coverage_check',
              status:
                resObj?.status === 'pending' || resObj?.status === 'running'
                  ? resObj.status
                  : 'running',
              progress: typeof resObj?.progress === 'number' ? resObj.progress : undefined,
              progress_message:
                typeof resObj?.progress_message === 'string'
                  ? resObj.progress_message
                  : undefined,
              elapsed_seconds:
                typeof resObj?.elapsed_seconds === 'number'
                  ? resObj.elapsed_seconds
                  : undefined,
            },
            { silentNoMatrix, throwOnError },
          );
        }

        // 兼容无 task_id 的直接同步返回兜底
        coveragePollTokenRef.current += 1;
        coverageTaskIdRef.current = null;
        setCoverageTaskId(null);
        setCoverageProgress(null);
        if (res.data && typeof res.data === 'object' && (res.data as { success?: boolean }).success === false) {
          const msg = String((res.data as { error?: unknown }).error || '覆盖率诊断失败');
          if (msg.includes('评分矩阵') || msg.includes('评分细则') || msg.includes('招标解读')) {
            setScoreCoverage(null);
            setCoverageStatus('no_matrix');
            setCoverageInfoMsg(msg);
          } else {
            setCoverageStatus('error');
            setCoverageInfoMsg(msg);
          }
          if (throwOnError) {
            throw new Error(msg);
          }
          return null;
        }
        const payload =
          res.data && typeof res.data === 'object' && 'data' in res.data
            ? (res.data as { data: Record<string, unknown> }).data
            : (res.data as Record<string, unknown>);
        setScoreCoverage(payload ?? null);
        setCoverageStatus('ready');
        setOutlineCoverageStale(false);
        return payload ?? null;
      } catch (e: unknown) {
        if (
          reqSeq !== coverageSeqRef.current ||
          projSeq !== projectSeqRef.current ||
          selectedProjectIdRef.current !== projectId
        ) {
          return null;
        }
        coverageTaskIdRef.current = null;
        setCoverageTaskId(null);
        setCoverageProgress(null);
        const msg = getApiErrorMessage(e, '覆盖率诊断失败');
        const isExplicitMissingMatrix =
          msg.includes('评分矩阵') ||
          msg.includes('评分细则') ||
          msg.includes('招标解读');
        if (isExplicitMissingMatrix || (msg.includes('400') && silentNoMatrix)) {
          setScoreCoverage(null);
          setCoverageStatus('no_matrix');
          setCoverageInfoMsg(
            isExplicitMissingMatrix
              ? msg
              : '当前项目尚未在「Step 1 招标解读」中提取到评分细则，完成解读后可在此使用 AI 核对目录漏项。',
          );
        } else {
          setCoverageStatus('error');
          setCoverageInfoMsg(msg);
        }
        if (throwOnError) {
          throw e instanceof Error ? e : new Error(msg);
        }
        return null;
      }
    },
    [pollScoreCoverageTask],
  );

  const processOutlineResult = useCallback(
    (
      projectId: string,
      data: Record<string, unknown> | null,
      expectedSeq?: number,
      options?: {
        resetCoverage?: boolean;
        savedCoverage?: Record<string, unknown> | null;
        serverCoverageStale?: boolean;
      },
    ) => {
      if (
        !projectId ||
        selectedProjectIdRef.current !== projectId ||
        (expectedSeq !== undefined && expectedSeq !== projectSeqRef.current)
      ) {
        return;
      }
      setOutlineResult(data);
      let payload = data;
      if (
        payload &&
        !payload.outline &&
        payload.data &&
        typeof payload.data === 'object' &&
        !Array.isArray(payload.data)
      ) {
        payload = payload.data as Record<string, unknown>;
      }
      const outline = payload?.outline || payload;
      const resultMode = (payload?.mode as string) || outlineModeRef.current;

      let scoringItems: Array<{ category: string; item: string; score: unknown }> = [];
      let matchedCount = 0;
      if (outline && typeof outline === 'object' && !Array.isArray(outline)) {
        const outlineObj = outline as Record<string, unknown>;
        const scoreMapping = outlineObj.score_mapping as Record<string, string> | undefined;
        if (scoreMapping && typeof scoreMapping === 'object' && !Array.isArray(scoreMapping)) {
          scoringItems = Object.entries(scoreMapping).map(([name, chapterId]) => ({
            category: '',
            item: name,
            score: `→ 章节 ${chapterId}`,
          }));
          matchedCount = Object.keys(scoreMapping).length;
        }
      }

      setOutlineBasis({
        mode: resultMode,
        scoringItems,
        matchedCount,
        totalItems: scoringItems.length,
      });

      let parsedNodes: OutlineNode[] = [];
      const nextSyntheticIds = new Set<string>();
      if (Array.isArray(outline)) {
        parsedNodes = normalizeOutlineNodes(outline as OutlineNode[], 'ol', 1, nextSyntheticIds);
      } else if (outline && typeof outline === 'object') {
        const outlineObj = outline as Record<string, unknown>;
        const rawNodes = (outlineObj.chapters || outlineObj.sections || []) as OutlineNode[];
        const scoreMapping = outlineObj.score_mapping as Record<string, string> | undefined;
        if (scoreMapping && typeof scoreMapping === 'object' && !Array.isArray(scoreMapping)) {
          const nodeScoreMap: Record<string, string[]> = {};
          for (const [scoreKey, chapterId] of Object.entries(scoreMapping)) {
            const cid = String(chapterId);
            if (!nodeScoreMap[cid]) nodeScoreMap[cid] = [];
            nodeScoreMap[cid].push(scoreKey);
          }
          const assignScoreMapping = (nodeList: OutlineNode[]): OutlineNode[] =>
            nodeList.map((node) => ({
              ...node,
              score_mapping: nodeScoreMap[node.id] || node.score_mapping || undefined,
              children: node.children ? assignScoreMapping(node.children) : [],
            }));
          parsedNodes = normalizeOutlineNodes(assignScoreMapping(rawNodes), 'ol', 1, nextSyntheticIds);
        } else {
          parsedNodes = normalizeOutlineNodes(rawNodes, 'ol', 1, nextSyntheticIds);
        }
      }

      syntheticOutlineNodeIdsRef.current = nextSyntheticIds;
      collectOutlineNodeIds(parsedNodes, usedOutlineNodeIdsRef.current);
      setOutlineNodes(parsedNodes);
      setOutlineDirty(false);
      if (options?.resetCoverage) {
        coverageSeqRef.current += 1;
        coveragePollTokenRef.current += 1;
        coverageTaskIdRef.current = null;
        setCoverageTaskId(null);
        setCoverageProgress(null);
        setScoreCoverage(null);
        setCoverageStatus('idle');
        setCoverageInfoMsg('');
        setOutlineCoverageStale(false);
      } else if (!coverageTaskIdRef.current) {
        const rawSavedCov =
          options?.savedCoverage !== undefined
            ? options.savedCoverage
            : (payload?.score_coverage_result ??
              (outline && typeof outline === 'object' && !Array.isArray(outline)
                ? (outline as Record<string, unknown>).score_coverage_result
                : null));
        const savedCovObj =
          rawSavedCov && typeof rawSavedCov === 'object' && !Array.isArray(rawSavedCov)
            ? (rawSavedCov as Record<string, unknown>)
            : null;
        const innerSavedCov =
          savedCovObj?.data &&
          typeof savedCovObj.data === 'object' &&
          !Array.isArray(savedCovObj.data)
            ? (savedCovObj.data as Record<string, unknown>)
            : savedCovObj;
        const hasValidSavedCoverage = Boolean(
          innerSavedCov &&
            (innerSavedCov.coverage_rate !== undefined ||
              innerSavedCov.covered_detail !== undefined ||
              innerSavedCov.uncovered_detail !== undefined),
        );
        if (hasValidSavedCoverage && innerSavedCov) {
          const serverStaleFlag =
            options?.serverCoverageStale !== undefined
              ? options.serverCoverageStale
              : typeof payload?.score_coverage_stale === 'boolean'
                ? payload.score_coverage_stale
                : undefined;
          const stale = isSavedScoreCoverageStale(parsedNodes, innerSavedCov, serverStaleFlag);
          setScoreCoverage(innerSavedCov);
          setCoverageStatus('ready');
          setCoverageInfoMsg('');
          setOutlineCoverageStale(stale);
        } else {
          setScoreCoverage(null);
          setCoverageStatus('idle');
          setOutlineCoverageStale(false);
        }
      }
      if (parsedNodes.length > 0) {
        setHasSavedOutline(true);
      }
      void loadChapters(projectId);
      setLoading(false);
    },
    [loadChapters],
  );

  const loadOutlineVersions = useCallback(async (projectId: string) => {
    if (!projectId) return;
    const reqSeq = projectSeqRef.current;
    setOutlineVersionsLoading(true);
    try {
      const res = await api.get<{ success?: boolean; versions?: OutlineVersionItem[] }>(
        `/generate/${projectId}/outline/versions`,
      );
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      setOutlineVersions(Array.isArray(res.data?.versions) ? res.data.versions : []);
    } catch {
      // 静默忽略版本加载异常，不影响主目录编辑
    } finally {
      if (reqSeq === projectSeqRef.current && selectedProjectIdRef.current === projectId) {
        setOutlineVersionsLoading(false);
      }
    }
  }, []);

  const loadChapterSubsections = useCallback(
    async (
      projectId: string,
      chapterId: string,
      expectedProjSeq?: number,
      expectedChSeq?: number,
      options?: { focusSubId?: string | null; preserveDirtySubContent?: boolean },
    ) => {
      if (!projectId || !chapterId) return;
      const reqProjSeq = expectedProjSeq ?? projectSeqRef.current;
      const reqChSeq = expectedChSeq ?? chapterLoadSeqRef.current;
      try {
        const res = await api.get<{
          success?: boolean;
          subsections?: ParsedSubsectionItem[];
        }>(`/generate/${projectId}/content/${chapterId}/subsections`);
        if (
          reqProjSeq !== projectSeqRef.current ||
          reqChSeq !== chapterLoadSeqRef.current ||
          selectedProjectIdRef.current !== projectId ||
          selectedChapterIdRef.current !== chapterId
        ) {
          return;
        }
        const subs = Array.isArray(res.data?.subsections) ? res.data.subsections : [];
        setChapterSubsections(subs);
        if (options?.focusSubId && subs.length > 0) {
          setExpandedSidebarChapterIds((prev) => ({ ...prev, [chapterId]: true }));
        }
        const targetSubId =
          options?.focusSubId !== undefined
            ? options.focusSubId
            : pendingSubsectionIdRef.current || selectedSubsectionIdRef.current;
        if (pendingSubsectionIdRef.current) {
          pendingSubsectionIdRef.current = null;
        }
        if (targetSubId) {
          const matched = subs.find((s) => s.sub_node_id === targetSubId);
          if (matched) {
            setSelectedSubsectionId(matched.sub_node_id);
            if (!(options?.preserveDirtySubContent && subsectionDirtyRef.current)) {
              setSubsectionContent(matched.content || '');
              setSubsectionDirty(false);
            }
          } else {
            setSelectedSubsectionId(null);
            setSubsectionContent('');
            setSubsectionDirty(false);
          }
        }
      } catch {
        // 忽略小节列表加载失败，保持整章视图可用
      }
    },
    [],
  );

  const loadOutline = useCallback(
    async (projectId: string, notifyIfEmpty: boolean = false) => {
      if (!projectId) return;
      const reqSeq = projectSeqRef.current;
      void loadOutlineVersions(projectId);
      try {
        const res = await generateApi.getOutline(projectId);
        if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
        const rawScoreMapping = (res.data as { score_mapping?: Record<string, unknown> })?.score_mapping;
        const chaptersMeta =
          rawScoreMapping &&
          typeof rawScoreMapping === 'object' &&
          rawScoreMapping.chapters &&
          typeof rawScoreMapping.chapters === 'object' &&
          !Array.isArray(rawScoreMapping.chapters)
            ? (rawScoreMapping.chapters as Record<string, { node_id?: unknown }>)
            : null;
        if (chaptersMeta) {
          const nextMap: Record<string, string> = {};
          for (const [cid, meta] of Object.entries(chaptersMeta)) {
            const nid = normalizeRawOutlineNodeId(meta?.node_id);
            if (nid) {
              nextMap[cid] = nid;
              usedOutlineNodeIdsRef.current.add(nid);
            }
          }
          chapterNodeIdMapRef.current = nextMap;
        } else {
          chapterNodeIdMapRef.current = {};
        }
        if (res.data?.has_outline && res.data.outline) {
          setHasSavedOutline(true);
          if (res.data.mode) setOutlineMode(res.data.mode);
          const rawSavedCov =
            res.data.score_coverage_result ??
            (typeof res.data.outline === 'object' && !Array.isArray(res.data.outline)
              ? (res.data.outline as Record<string, unknown>).score_coverage_result
              : null);
          const savedCov =
            rawSavedCov && typeof rawSavedCov === 'object' && !Array.isArray(rawSavedCov)
              ? (rawSavedCov as Record<string, unknown>)
              : null;
          processOutlineResult(
            projectId,
            {
              outline: res.data.outline,
              mode: res.data.mode || 'aligned',
              score_coverage_result: savedCov,
              score_coverage_stale: res.data.score_coverage_stale,
            },
            reqSeq,
            {
              savedCoverage: savedCov,
              serverCoverageStale: res.data.score_coverage_stale,
            },
          );
        } else {
          setHasSavedOutline(false);
          if (notifyIfEmpty) {
            setOutlineSaveMsg({ type: 'error', text: '当前项目暂无已保存的目录，请点击「AI 生成目录」或手动添加章节' });
            setTimeout(() => {
              if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
            }, 4000);
          }
          coverageSeqRef.current += 1;
          coveragePollTokenRef.current += 1;
          coverageTaskIdRef.current = null;
          setCoverageTaskId(null);
          setCoverageProgress(null);
          setScoreCoverage(null);
          setCoverageStatus('idle');
          setOutlineCoverageStale(false);
        }
      } catch (e) {
        if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
        console.error('加载已保存大纲失败', e);
        if (notifyIfEmpty) {
          setError(getApiErrorMessage(e, '重新加载已存目录失败'));
        }
      }
    },
    [processOutlineResult, loadOutlineVersions],
  );

  const refreshSelectedChapterContent = useCallback(
    async (
      projectId: string,
      chapterId: string,
      expectedProjSeq?: number,
      options?: { preserveDirtyContent?: boolean },
    ) => {
      if (!projectId || !chapterId) return;
      const reqProjSeq = expectedProjSeq ?? projectSeqRef.current;
      const reqSeq = ++chapterLoadSeqRef.current;
      try {
        const res = await generateApi.getChapterContent(projectId, chapterId);
        if (
          reqProjSeq !== projectSeqRef.current ||
          reqSeq !== chapterLoadSeqRef.current ||
          selectedProjectIdRef.current !== projectId ||
          selectedChapterIdRef.current !== chapterId ||
          activeSseChapterIdRef.current === chapterId
        ) {
          return;
        }
        const ch = res.data?.chapter;
        const illUrl = String(
          (ch as (typeof ch & { illustration_data_url?: string | null }) | undefined)
            ?.illustration_data_url || '',
        );
        const keepDirty = Boolean(options?.preserveDirtyContent && contentDirtyRef.current);
        if (!keepDirty) {
          setStreamContent(ch?.content || '');
          setContentDirty(false);
        }
        setContentLoadedChapterId(chapterId);
        setChapterSupplement(ch?.supplement || '');
        setChapterHints(ch?.chapter_hints || null);
        setChapterHasIllustration(Boolean(ch?.has_illustration || illUrl));
        setChapterIllustrationUrl(illUrl);
        setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
        setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
        setSupplementDirty(false);
        void loadChapterSubsections(projectId, chapterId, reqProjSeq, reqSeq, {
          preserveDirtySubContent: Boolean(options?.preserveDirtyContent),
        });
      } catch {
        // 静默刷新失败不打断用户当前操作
      }
    },
    [loadChapterSubsections],
  );

  const pollOutlineTask = useCallback(
    async (
      projectId: string,
      taskId: string,
      reqSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
      isRewriteHint?: boolean,
    ) => {
      const pollToken = ++outlinePollTokenRef.current;
      const isStale = () =>
        reqSeq !== projectSeqRef.current ||
        pollToken !== outlinePollTokenRef.current ||
        selectedProjectIdRef.current !== projectId;

      const initialMeta =
        initialTask?.meta && typeof initialTask.meta === 'object'
          ? (initialTask.meta as Record<string, unknown>)
          : null;
      let isRewriteTask = Boolean(isRewriteHint || initialMeta?.rewritten);

      setLoading(true);
      setOutlineTaskId(taskId);
      setOutlineRewriteRunning(isRewriteTask);
      setError('');
      setGeneratingProgress(
        initialTask?.progress_message ||
          (isRewriteTask
            ? '正在按修改意见重写标书目录，请耐心等待（约 1-3 分钟）...'
            : '目录生成中，请耐心等待（约 1-3 分钟）...'),
      );
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'outline_gen',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.1,
        progress_message:
          initialTask?.progress_message ||
          (isRewriteTask ? '正在按修改意见重写标书目录...' : '正在生成标书目录...'),
      });

      const maxPolls = 180;
      const pollInterval = 3000;
      try {
        for (let i = 0; i < maxPolls; i++) {
          if (isStale()) return;
          if (i > 0) {
            await new Promise((r) => setTimeout(r, pollInterval));
            if (isStale()) return;
          }
          try {
            const statusRes = await generateApi.getTaskStatus(taskId);
            if (isStale()) return;
            const task = statusRes.data;
            const taskMeta =
              task?.meta && typeof task.meta === 'object'
                ? (task.meta as Record<string, unknown>)
                : null;
            if (taskMeta?.rewritten && !isRewriteTask) {
              isRewriteTask = true;
              setOutlineRewriteRunning(true);
            }

            if (task.status === 'completed') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setGeneratingProgress('');
              const result = task.result;
              if (result && result.success === false) {
                setError(
                  result.error ||
                    (isRewriteTask ? '按意见重写目录失败，请重试' : '目录生成结果为空，请重试'),
                );
                setLoading(false);
                return;
              }
              const resultData =
                result && typeof result === 'object' && result.data && typeof result.data === 'object'
                  ? (result.data as Record<string, unknown>)
                  : (result as Record<string, unknown> | null);
              const wasRewrite = Boolean(isRewriteTask || resultData?.rewritten);
              const chapterCount = extractOutlineChapterCount(result);

              processOutlineResult(projectId, result, reqSeq, {
                resetCoverage: true,
              });
              void refreshChapterNodeIdMap(projectId, reqSeq);
              void loadOutlineVersions(projectId);
              void loadPipelineGates(projectId);
              void refreshProjects().catch(() => undefined);

              if (wasRewrite) {
                setOutlineFeedback('');
              }
              setOutlineSaveMsg({
                type: 'success',
                text: wasRewrite
                  ? `已按修改意见重写目录并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`
                  : `已重新生成标书目录并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`,
              });
              setTimeout(() => {
                if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
              }, 5000);
              return;
            } else if (task.status === 'failed' || task.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setGeneratingProgress('');
              setError(
                task.error ||
                  (task.status === 'cancelled'
                    ? isRewriteTask
                      ? '按意见重写目录已取消'
                      : '目录生成已取消'
                    : isRewriteTask
                      ? '按意见重写目录失败'
                      : '目录生成失败'),
              );
              setLoading(false);
              return;
            } else {
              const elapsed = task.elapsed_seconds ? `${Math.round(task.elapsed_seconds)}s` : '';
              const pct =
                typeof task.progress === 'number' && task.progress > 0
                  ? `${Math.round(task.progress <= 1 ? task.progress * 100 : task.progress)}%`
                  : '';
              const msg =
                task.progress_message || (isRewriteTask ? '正在按意见重写目录...' : '目录生成中...');
              const suffix = [pct, elapsed].filter(Boolean).join(' · ');
              setGeneratingProgress(suffix ? `${msg} (${suffix})` : msg);
            }
          } catch {
            if (isStale()) return;
            // 轮询瞬时失败继续重试
          }
        }
        if (isStale()) return;
        setGeneratingProgress('');
        setError(
          isRewriteTask
            ? '按意见重写目录超时，请稍后刷新查看结果'
            : '目录生成超时，请稍后刷新查看结果',
        );
      } finally {
        if (!isStale()) {
          setLoading(false);
          setOutlineTaskId(null);
          setOutlineRewriteRunning(false);
        }
      }
    },
    [processOutlineResult, refreshChapterNodeIdMap, loadOutlineVersions, loadPipelineGates, refreshProjects],
  );

  const handleCancelOutlineTask = async () => {
    const tid = outlineTaskId;
    const wasRewrite = outlineRewriteRunning;
    outlinePollTokenRef.current += 1;
    setOutlineTaskId(null);
    setLoading(false);
    setOutlineRewriteRunning(false);
    setGeneratingProgress('');
    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }
    setOutlineSaveMsg({
      type: 'error',
      text: wasRewrite ? '已取消按意见重写目录' : '已取消 AI 生成目录',
    });
  };

  const pollPipelineTask = useCallback(
    async (
      projectId: string,
      taskId: string,
      reqSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
    ) => {
      const runToken = ++pipelineRunTokenRef.current;
      const isStale = () =>
        pipelineRunTokenRef.current !== runToken ||
        reqSeq !== projectSeqRef.current ||
        selectedProjectIdRef.current !== projectId;

      const toPct = (raw: unknown): number => {
        const n = Number(raw ?? 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
      };

      setShowPipelinePanel(true);
      setPipelineRunning(true);
      setPipelineTaskId(taskId);
      setPipelineProgress({
        progress: Math.max(5, toPct(initialTask?.progress)),
        message: String(initialTask?.progress_message || '智能流水线推进中...'),
        status: String(initialTask?.status || 'running'),
      });
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'multi_agent_pipeline',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.05,
        progress_message: initialTask?.progress_message || '智能流水线推进中...',
      });

      let lastPipelineCompletedChapters = Math.max(
        0,
        Number(((initialTask?.meta || {}) as Record<string, unknown>).completed_chapters || 0),
      );

      try {
        for (let i = 0; i < 240; i++) {
          if (isStale()) return;
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 2500));
            if (isStale()) return;
          }
          try {
            const stRes = await generateApi.getTaskStatus(taskId);
            if (isStale()) return;
            const t = stRes.data as {
              status?: string;
              progress?: number;
              progress_message?: string;
              error?: string;
              meta?: Record<string, unknown>;
              result?: Record<string, unknown>;
            };
            setPipelineProgress({
              progress: toPct(t.progress),
              message: String(t.progress_message || '智能流水线推进中...'),
              status: String(t.status || 'running'),
            });
            const pipeCompletedChs = Math.max(0, Number(t.meta?.completed_chapters || 0));
            if (pipeCompletedChs > lastPipelineCompletedChapters) {
              lastPipelineCompletedChapters = pipeCompletedChs;
              void loadChapters(projectId);
              if (selectedChapterIdRef.current) {
                void refreshSelectedChapterContent(projectId, selectedChapterIdRef.current, reqSeq);
              }
            }
            await loadPipelineGates(projectId);
            if (isStale()) return;

            if (t.status === 'completed') {
              useTaskStore.getState().markTaskConsumed(taskId);
              const r = (t.result || {}) as Record<string, unknown>;
              const innerData =
                r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : r;
              const stageResults =
                innerData.stage_results && typeof innerData.stage_results === 'object'
                  ? (innerData.stage_results as Record<string, Record<string, unknown>>)
                  : {};
              const errorsArr = Array.isArray(innerData.errors)
                ? (innerData.errors as Array<Record<string, unknown>>)
                : [];

              let blockedStage: string | null = null;
              let resumeTargetStage: string | null = null;
              let blockedGateName = '';
              let blockedReason = '';
              for (const [stId, stResObj] of Object.entries(stageResults)) {
                if (stResObj && stResObj.gate_blocked) {
                  blockedStage = stId;
                  const stageSucceeded = stResObj.success === true;
                  resumeTargetStage = stageSucceeded ? PIPELINE_NEXT_STAGE[stId] || null : stId;
                  blockedGateName = String(
                    stResObj.gate_name || (stageSucceeded ? PIPELINE_STAGE_GATE[stId] : '') || stId,
                  );
                  blockedReason = String(stResObj.error || stResObj.gate_reason || '');
                  break;
                }
              }

              const firstErr = errorsArr[0];
              const firstErrStage =
                firstErr && typeof firstErr.stage === 'string' ? firstErr.stage : null;
              const firstErrMsg =
                firstErr && typeof firstErr.error === 'string' ? firstErr.error : '';
              const failed = r.success === false || Boolean(blockedStage) || errorsArr.length > 0;

              if (blockedStage) {
                setPipelineResumeStage(resumeTargetStage);
                const gateLabel = getPipelineGateLabel(blockedGateName);
                const resumeLabel = getPipelineStageLabel(resumeTargetStage);
                const blockedLabel = getPipelineStageLabel(blockedStage);
                const resumeHint = resumeTargetStage
                  ? `在下方确认「${gateLabel}」通过后，点击「从「${resumeLabel}」继续自动生成」`
                  : `请在下方确认「${gateLabel}」完成人工复核`;
                setPipelineMsg({
                  type: 'info',
                  text: blockedReason
                    ? `${blockedReason}（${resumeHint}）`
                    : `自动流程已在「${blockedLabel}」阶段暂停，${resumeHint}。`,
                });
              } else if (failed) {
                setPipelineResumeStage(firstErrStage);
                setPipelineMsg({
                  type: 'error',
                  text:
                    firstErrMsg ||
                    String(r.error || '全流程自动生成未完全通过，请查看具体阶段报错后重试。'),
                });
              } else {
                setPipelineResumeStage(null);
                setPipelineMsg({
                  type: 'success',
                  text: '全流程自动生成已完成！已同步刷新标书目录与章节正文。',
                });
              }

              await loadOutline(projectId);
              if (isStale()) return;
              await loadChapters(projectId);
              if (isStale()) return;
              void refreshProjects().catch(() => undefined);
              return;
            }
            if (t.status === 'failed' || t.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setPipelineMsg({
                type: t.status === 'cancelled' ? 'info' : 'error',
                text:
                  t.status === 'cancelled'
                    ? '已停止全流程自动生成，已生成的目录与章节内容已保留。'
                    : t.error || '全流程自动生成失败，请重试',
              });
              return;
            }
          } catch {
            if (isStale()) return;
            // 轮询瞬时错误忽略继续
          }
        }
        if (!isStale()) {
          setPipelineMsg({
            type: 'info',
            text: '流水线仍在后台运行，可稍后点击刷新查看最新进度',
          });
        }
      } finally {
        if (!isStale()) {
          setPipelineRunning(false);
          setPipelineTaskId(null);
        }
      }
    },
    [loadPipelineGates, loadOutline, loadChapters, refreshProjects, refreshSelectedChapterContent],
  );

  const handleCancelPipelineTask = async () => {
    const tid = pipelineTaskId;
    pipelineRunTokenRef.current += 1;
    setPipelineTaskId(null);
    setPipelineRunning(false);
    setPipelineProgress(null);
    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }
    setPipelineMsg({
      type: 'info',
      text: '已停止全流程自动生成，已生成的目录与章节内容已自动保留。',
    });
  };

  const pollBatchTask = useCallback(
    async (
      projectId: string,
      taskId: string,
      reqSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
    ) => {
      const pollToken = ++batchPollTokenRef.current;
      const isStale = () =>
        batchPollTokenRef.current !== pollToken ||
        reqSeq !== projectSeqRef.current ||
        selectedProjectIdRef.current !== projectId;

      batchTaskIdRef.current = taskId;
      setBatchTaskId(taskId);
      setBatchRunning(true);

      const initMeta = (initialTask?.meta || {}) as Record<string, unknown>;
      const initTotal = Math.max(Number(initMeta.total_chapters || 0), 0);
      const initCompleted = Math.max(Number(initMeta.completed_count || 0), 0);
      const initConcurrency = Math.max(1, Math.min(5, Number(initMeta.concurrency || 3)));
      const initActiveChapters = extractBatchActiveChapters(initMeta);
      const initCompletedIds = Array.isArray(initMeta.completed_chapter_ids)
        ? initMeta.completed_chapter_ids.map((x) => String(x || '').trim()).filter(Boolean)
        : [];
      const initIllustratedIds = Array.isArray(initMeta.completed_illustration_chapter_ids)
        ? initMeta.completed_illustration_chapter_ids
            .map((x) => String(x || '').trim())
            .filter(Boolean)
        : [];
      const initCurId =
        initActiveChapters[0]?.chapter_id ||
        (initMeta.current_chapter_id ? String(initMeta.current_chapter_id) : null);
      const initCurTitle =
        initActiveChapters[0]?.title || String(initMeta.current_chapter_title || '');
      const initPct =
        typeof initialTask?.progress === 'number'
          ? Math.min(100, Math.round(initialTask.progress <= 1 ? initialTask.progress * 100 : initialTask.progress))
          : 0;

      setBatchCurrentChapterId(initCurId);
      setBatchActiveChapters(initActiveChapters);
      setBatchProgress({
        index: initTotal > 0 ? Math.min(initTotal, initCompleted + 1) : 1,
        completed: initCompleted,
        total: initTotal,
        title: initCurTitle,
        progress: initPct,
        concurrency: initConcurrency,
        message: String(initialTask?.progress_message || '正在后台批量撰写章节...'),
      });

      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'batch_chapter_gen',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0,
        progress_message: initialTask?.progress_message || '正在后台批量撰写章节...',
        meta: initMeta,
      });

      let lastCompletedCount = initCompleted;
      const seenCompletedIds = new Set<string>(initCompletedIds);
      const seenIllustratedIds = new Set<string>(initIllustratedIds);

      try {
        for (let i = 0; i < 2400; i++) {
          if (isStale()) return;
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 1500));
            if (isStale()) return;
          }
          try {
            const res = await tasksApi.get(taskId);
            if (isStale()) return;
            const task = res.data;
            const meta = (task.meta || {}) as Record<string, unknown>;
            const total = Math.max(Number(meta.total_chapters || initTotal || 0), 0);
            const completed = Math.max(Number(meta.completed_count || 0), 0);
            const concurrencyVal = Math.max(
              1,
              Math.min(5, Number(meta.concurrency || initConcurrency || 3)),
            );
            const activeChapters = extractBatchActiveChapters(meta);
            const completedIds = Array.isArray(meta.completed_chapter_ids)
              ? meta.completed_chapter_ids.map((x) => String(x || '').trim()).filter(Boolean)
              : [];
            const illustratedIds = Array.isArray(meta.completed_illustration_chapter_ids)
              ? meta.completed_illustration_chapter_ids
                  .map((x) => String(x || '').trim())
                  .filter(Boolean)
              : [];
            const curId =
              activeChapters[0]?.chapter_id ||
              (meta.current_chapter_id ? String(meta.current_chapter_id) : null);
            const curTitle =
              activeChapters[0]?.title || String(meta.current_chapter_title || '');
            const lastCompletedId = meta.last_completed_chapter_id
              ? String(meta.last_completed_chapter_id)
              : null;
            const pct =
              typeof task.progress === 'number'
                ? Math.min(100, Math.round(task.progress <= 1 ? task.progress * 100 : task.progress))
                : total > 0
                  ? Math.round((completed / total) * 100)
                  : 0;

            setBatchCurrentChapterId(curId);
            setBatchActiveChapters(activeChapters);
            setBatchProgress({
              index: total > 0 ? Math.min(total, completed + 1) : 1,
              completed,
              total,
              title: curTitle,
              progress: pct,
              concurrency: concurrencyVal,
              message: String(task.progress_message || ''),
            });

            const newlyCompletedIds: string[] = [];
            for (const cid of completedIds) {
              if (!seenCompletedIds.has(cid)) {
                seenCompletedIds.add(cid);
                newlyCompletedIds.push(cid);
              }
            }
            const newlyIllustratedIds: string[] = [];
            for (const cid of illustratedIds) {
              if (!seenIllustratedIds.has(cid)) {
                seenIllustratedIds.add(cid);
                newlyIllustratedIds.push(cid);
              }
            }

            // 任一章完成正文落库或完成配图落盘立即刷新章节目录；若命中当前查看章，自动回显全文或浮现配图预览卡片（保护未保存手动编辑）
            if (
              completed > lastCompletedCount ||
              newlyCompletedIds.length > 0 ||
              newlyIllustratedIds.length > 0
            ) {
              lastCompletedCount = Math.max(lastCompletedCount, completed);
              void loadChapters(projectId);
              const focusCid = selectedChapterIdRef.current;
              const hitContent =
                Boolean(focusCid) &&
                (newlyCompletedIds.includes(focusCid) ||
                  (Boolean(lastCompletedId) && focusCid === lastCompletedId));
              const hitIllustration =
                Boolean(focusCid) && newlyIllustratedIds.includes(focusCid);
              if (focusCid && (hitContent || hitIllustration)) {
                void refreshSelectedChapterContent(projectId, focusCid, reqSeq, {
                  preserveDirtyContent: hitIllustration && !hitContent,
                });
              }
            }

            if (task.status === 'completed') {
              useTaskStore.getState().markTaskConsumed(taskId);
              batchTaskIdRef.current = null;
              setBatchTaskId(null);
              setBatchRunning(false);
              setBatchCurrentChapterId(null);
              setBatchActiveChapters([]);
              setBatchProgress(null);

              await loadChapters(projectId);
              if (isStale()) return;
              if (selectedChapterIdRef.current) {
                void refreshSelectedChapterContent(projectId, selectedChapterIdRef.current, reqSeq);
              }
              void refreshProjects().catch(() => undefined);

              const r = (task.result || {}) as {
                success?: boolean;
                total?: number;
                completed?: number;
                failed?: Array<{ title?: string; error?: string }>;
                warnings?: string[];
                error?: string;
              };
              const failedList = Array.isArray(r.failed) ? r.failed : [];
              const warningList = Array.isArray(r.warnings)
                ? r.warnings.map((w) => String(w || '').trim()).filter(Boolean)
                : [];
              if (failedList.length > 0) {
                const names = failedList.map((f) => f.title || '未知章节').join('、');
                const warnSuffix =
                  warningList.length > 0
                    ? `；另检测到 ${warningList.length} 条 AI 配图异常（${warningList[0]}）`
                    : '';
                setError(
                  `批量生成结束，以下 ${failedList.length} 章失败，可点击左侧章节单独重试：${names}${warnSuffix}`,
                );
              } else if (warningList.length > 0) {
                const doneCnt = r.completed ?? total;
                const previewWarn = warningList.slice(0, 2).join('；');
                const moreSuffix = warningList.length > 2 ? ` 等共 ${warningList.length} 条` : '';
                setChapterSaveMsg({
                  type: 'error',
                  text: `全部 ${doneCnt} 个章节正文已生成并保存，但 AI 配图存在失败/超时：${previewWarn}${moreSuffix}`,
                });
              } else {
                const doneCnt = r.completed ?? total;
                setChapterSaveMsg({
                  type: 'success',
                  text: `全部 ${doneCnt} 个章节已在后台生成完成并自动保存！`,
                });
                setTimeout(() => {
                  if (projectSeqRef.current === reqSeq) {
                    setChapterSaveMsg(null);
                  }
                }, 5000);
              }
              return;
            }

            if (task.status === 'failed' || task.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              batchTaskIdRef.current = null;
              setBatchTaskId(null);
              setBatchRunning(false);
              setBatchCurrentChapterId(null);
              setBatchActiveChapters([]);
              setBatchProgress(null);

              await loadChapters(projectId);
              if (isStale()) return;
              if (selectedChapterIdRef.current) {
                void refreshSelectedChapterContent(projectId, selectedChapterIdRef.current, reqSeq);
              }
              void refreshProjects().catch(() => undefined);

              if (task.status === 'cancelled') {
                setChapterSaveMsg({ type: 'success', text: '已停止批量生成，已完成章节已保留' });
                setTimeout(() => {
                  if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
                }, 4000);
              } else {
                setError(task.error || '批量生成失败，请重试');
              }
              return;
            }
          } catch {
            if (isStale()) return;
            // 轮询瞬时错误继续重试
          }
        }
        if (!isStale()) {
          batchTaskIdRef.current = null;
          setBatchTaskId(null);
          setBatchRunning(false);
          setBatchCurrentChapterId(null);
          setBatchActiveChapters([]);
          setBatchProgress(null);
          setError('批量生成等待超时，任务可能仍在后台运行，请稍后刷新页面查看最新进度。');
        }
      } finally {
        // 终态或超时分支均已清理状态
      }
    },
    [loadChapters, refreshSelectedChapterContent, refreshProjects],
  );

  const pollStructureTask = useCallback(
    async (
      projectId: string,
      taskId: string,
      reqSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
    ) => {
      const pollToken = ++structurePollTokenRef.current;
      const isStale = () =>
        structurePollTokenRef.current !== pollToken ||
        reqSeq !== projectSeqRef.current ||
        selectedProjectIdRef.current !== projectId;

      const initMeta = (initialTask?.meta || {}) as Record<string, unknown>;
      const stType = String(initMeta.structure_type || '');
      const applyMode = String(initMeta.apply_mode || 'append');
      const tplLabel =
        String(initMeta.structure_label || '') ||
        STRUCTURE_TEMPLATES.find((t) => t.key === stType)?.label ||
        stType ||
        '标准目录骨架';
      const toPct = (raw: unknown): number => {
        const n = Number(raw ?? 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
      };

      setStructureTaskId(taskId);
      if (stType) {
        setStructureLoadingKey(`${stType}:${applyMode}`);
      } else {
        setStructureLoadingKey('structure:running');
      }
      setStructureProgress({
        progress: Math.max(8, toPct(initialTask?.progress)),
        message: String(initialTask?.progress_message || `正在生成「${tplLabel}」并自动同步目录...`),
        elapsed: Math.round(Number(initialTask?.elapsed_seconds || 0)),
        label: tplLabel,
      });
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'structure_gen',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.1,
        progress_message:
          initialTask?.progress_message || `正在生成「${tplLabel}」标准目录骨架...`,
        meta: initMeta,
      });

      try {
        for (let i = 0; i < 240; i++) {
          if (isStale()) return;
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 1800));
            if (isStale()) return;
          }
          try {
            const res = await tasksApi.get(taskId);
            if (isStale()) return;
            const task = res.data;
            const meta = (task.meta || {}) as Record<string, unknown>;
            const curLabel =
              String(meta.structure_label || '') || tplLabel;
            setStructureProgress({
              progress: Math.max(8, toPct(task.progress)),
              message: String(task.progress_message || `正在生成「${curLabel}」...`),
              elapsed: Math.round(Number(task.elapsed_seconds || 0)),
              label: curLabel,
            });

            if (task.status === 'completed') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setStructureTaskId(null);
              setStructureLoadingKey(null);
              setStructureProgress(null);

              const r = (task.result || {}) as {
                success?: boolean;
                error?: string;
                apply_mode?: string;
                added_count?: number;
                total_chapters?: number;
                structure_label?: string;
              };
              if (r.success === false) {
                setError(r.error || `套用「${curLabel}」失败，请重试`);
                return;
              }
              await loadOutline(projectId);
              if (isStale()) return;
              await loadChapters(projectId);
              if (isStale()) return;
              void refreshChapterNodeIdMap(projectId, reqSeq);
              void loadPipelineGates(projectId);
              void refreshProjects().catch(() => undefined);

              if (r.apply_mode === 'replace') {
                coverageSeqRef.current += 1;
                coveragePollTokenRef.current += 1;
                coverageTaskIdRef.current = null;
                setCoverageTaskId(null);
                setCoverageProgress(null);
                setScoreCoverage(null);
                setCoverageStatus('idle');
                setOutlineCoverageStale(false);
              } else if ((r.added_count ?? 0) > 0) {
                setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
              } else if (!scoreCoverageRef.current) {
                setOutlineCoverageStale(false);
              }

              const finalLabel = r.structure_label || curLabel;
              const msg =
                r.apply_mode === 'replace'
                  ? `已使用「${finalLabel}」替换目录并自动保存（共 ${r.total_chapters ?? 0} 章）`
                  : (r.added_count ?? 0) > 0
                    ? `已从「${finalLabel}」目录库追加 ${r.added_count} 个章节并自动保存`
                    : `「${finalLabel}」中的章节均已在目录中，无需重复追加`;
              setOutlineSaveMsg({ type: 'success', text: msg });
              setTimeout(() => {
                if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
              }, 4500);
              return;
            }

            if (task.status === 'failed' || task.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setStructureTaskId(null);
              setStructureLoadingKey(null);
              setStructureProgress(null);
              if (task.status === 'cancelled') {
                setOutlineSaveMsg({ type: 'error', text: `已取消「${curLabel}」目录骨架套用` });
              } else {
                setError(task.error || `应用标准目录模板「${curLabel}」失败`);
              }
              return;
            }
          } catch {
            if (isStale()) return;
            // 瞬时轮询错误继续重试
          }
        }
        if (!isStale()) {
          setStructureTaskId(null);
          setStructureLoadingKey(null);
          setStructureProgress(null);
          setError('套用标准目录模板等待超时，请稍后刷新查看或重试。');
        }
      } finally {
        // 终态或超时分支均已清理状态
      }
    },
    [loadOutline, loadChapters, refreshChapterNodeIdMap, loadPipelineGates, refreshProjects],
  );

  const pollExpandTask = useCallback(
    async (
      projectId: string,
      chapterId: string,
      taskId: string,
      reqSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
      selRange: { start: number; end: number } | null = null,
    ) => {
      const pollToken = ++expandPollTokenRef.current;
      const isStale = () =>
        expandPollTokenRef.current !== pollToken ||
        reqSeq !== projectSeqRef.current ||
        selectedProjectIdRef.current !== projectId;

      const initMeta = (initialTask?.meta || {}) as Record<string, unknown>;
      const taskMode = String(initMeta.mode || initMeta.action || 'rewrite') as ChapterExpandMode;
      const toPct = (raw: unknown): number => {
        const n = Number(raw ?? 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
      };

      setExpandTaskId(taskId);
      setExpandTaskChapterId(chapterId);
      setExpandLoading(true);
      setExpandProgress({
        progress: Math.max(10, toPct(initialTask?.progress)),
        message: String(initialTask?.progress_message || '正在执行 AI 章节精修...'),
        elapsed: Math.round(Number(initialTask?.elapsed_seconds || 0)),
        mode: taskMode,
      });
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'chapter_expand',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.1,
        progress_message: initialTask?.progress_message || '正在执行 AI 章节精修...',
        meta: { ...initMeta, chapter_id: chapterId, action: taskMode, mode: taskMode },
      });

      try {
        for (let i = 0; i < 240; i++) {
          if (isStale()) return;
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 1500));
            if (isStale()) return;
          }
          try {
            const res = await tasksApi.get(taskId);
            if (isStale()) return;
            const task = res.data;
            setExpandProgress({
              progress: Math.max(10, toPct(task.progress)),
              message: String(task.progress_message || '正在执行 AI 章节精修...'),
              elapsed: Math.round(Number(task.elapsed_seconds || 0)),
              mode: taskMode,
            });

            if (task.status === 'completed') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setExpandTaskId(null);
              setExpandTaskChapterId(null);
              setExpandLoading(false);
              setExpandProgress(null);

              const r = (task.result || {}) as {
                success?: boolean;
                data?: ChapterExpandData;
                error?: string;
              };
              if (r.success === false || !r.data || typeof r.data.revised !== 'string') {
                setError(r.error || 'AI 章节精修返回结果为空，请重试');
                return;
              }
              const previewData: ChapterExpandData = {
                ...r.data,
                original: typeof r.data.original === 'string' ? r.data.original : '',
              };
              if (chapterId) {
                completedExpandByChapterRef.current[chapterId] = {
                  preview: previewData,
                  selectionRange: selRange,
                  mode: taskMode,
                };
              }
              if (selectedChapterIdRef.current === chapterId) {
                setExpandSelectionRange(selRange);
                setExpandPreview(previewData);
                setExpandMode(taskMode);
                setDiffViewMode('changes');
              } else {
                setChapterSaveMsg({
                  type: 'success',
                  text: '后台 AI 改写已完成，切回对应章节即可查看新旧对比预览！',
                });
              }
              return;
            }

            if (task.status === 'failed' || task.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setExpandTaskId(null);
              setExpandTaskChapterId(null);
              setExpandLoading(false);
              setExpandProgress(null);
              if (task.status === 'failed') {
                setError(task.error || 'AI 章节精修失败，请重试');
              }
              return;
            }
          } catch {
            if (isStale()) return;
            // 瞬时轮询错误继续重试
          }
        }
        if (!isStale()) {
          setExpandTaskId(null);
          setExpandTaskChapterId(null);
          setExpandLoading(false);
          setExpandProgress(null);
          setError('AI 章节精修等待超时，请稍后重试。');
        }
      } finally {
        // 终态或超时分支均已清理状态
      }
    },
    [],
  );

  const loadChapterIllustrationVersions = useCallback(
    async (projectId: string, chapterId: string, expectedProjSeq?: number) => {
      if (!projectId || !chapterId) return;
      const reqSeq = expectedProjSeq ?? projectSeqRef.current;
      setIllustrationVersionsLoading(true);
      try {
        const res = await api.get<{
          success?: boolean;
          has_illustration?: boolean;
          illustration_data_url?: string | null;
          versions?: ChapterIllustrationVersionItem[];
        }>(`/generate/${projectId}/content/${chapterId}/illustration/versions`);
        if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) {
          return;
        }
        const versions = Array.isArray(res.data?.versions) ? res.data.versions : [];
        setIllustrationVersionsByChapter((prev) => ({ ...prev, [chapterId]: versions }));
        if (selectedChapterIdRef.current === chapterId) {
          const hasIll = Boolean(res.data?.has_illustration);
          const dataUrl = String(res.data?.illustration_data_url || '');
          setChapterHasIllustration(hasIll);
          setChapterIllustrationUrl(hasIll ? dataUrl : '');
          if (!hasIll) {
            setAiImageResultByChapter((prev) => {
              if (!(chapterId in prev)) return prev;
              const next = { ...prev };
              delete next[chapterId];
              return next;
            });
          }
        }
      } catch {
        // 静默忽略配图历史加载失败，不影响章节正文展示
      } finally {
        if (reqSeq === projectSeqRef.current && selectedProjectIdRef.current === projectId) {
          setIllustrationVersionsLoading(false);
        }
      }
    },
    [],
  );

  const pollAiImageTask = useCallback(
    async (
      projectId: string,
      chapterId: string,
      taskId: string,
      reqSeq: number,
      initialTask?: Partial<BackgroundTaskResponse> | null,
      promptText: string = '',
    ) => {
      const chapterKey = chapterId || '__project__';
      const sessionGen = aiImageSessionGenRef.current;
      const pollToken = (aiImagePollTokensRef.current[chapterKey] =
        (aiImagePollTokensRef.current[chapterKey] || 0) + 1);
      const isStale = () =>
        aiImageSessionGenRef.current !== sessionGen ||
        aiImagePollTokensRef.current[chapterKey] !== pollToken ||
        reqSeq !== projectSeqRef.current ||
        (projectId ? selectedProjectIdRef.current !== projectId : false);

      const toPct = (raw: unknown): number => {
        const n = Number(raw ?? 0);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
      };

      const clearChapterTask = () => {
        setChapterAiImageSyncPending(chapterKey, false);
        syncAiImageTasksByChapter((prev) => {
          if (!(chapterKey in prev)) return prev;
          const next = { ...prev };
          delete next[chapterKey];
          return next;
        });
      };

      setChapterAiImageSyncPending(chapterKey, false);
      syncAiImageTasksByChapter((prev) => ({
        ...prev,
        [chapterKey]: {
          taskId,
          progress: Math.max(8, toPct(initialTask?.progress)),
          message: String(initialTask?.progress_message || '正在提交云端 AI 配图请求...'),
          elapsed: Math.round(Number(initialTask?.elapsed_seconds || 0)),
          prompt: promptText,
        },
      }));

      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'chapter_image_gen',
        project_id: projectId || null,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.08,
        progress_message: initialTask?.progress_message || '正在生成章节 AI 配图...',
        meta: {
          ...(initialTask?.meta || {}),
          chapter_id: chapterId || '',
          prompt: promptText.slice(0, 80),
        },
      });

      try {
        for (let i = 0; i < 240; i++) {
          if (isStale()) return;
          if (i > 0) {
            await new Promise((r) => setTimeout(r, 1200));
            if (isStale()) return;
          }
          try {
            const res = await tasksApi.get(taskId);
            if (isStale()) return;
            const task = res.data;
            syncAiImageTasksByChapter((prev) => ({
              ...prev,
              [chapterKey]: {
                taskId,
                progress: Math.max(8, toPct(task.progress)),
                message: String(task.progress_message || '云端正在生成高清 AI 配图...'),
                elapsed: Math.round(Number(task.elapsed_seconds || 0)),
                prompt: promptText || String(task.meta?.prompt || ''),
              },
            }));

            if (task.status === 'completed') {
              useTaskStore.getState().markTaskConsumed(taskId);
              clearChapterTask();

              const r = (task.result || {}) as {
                success?: boolean;
                data?: {
                  image_url?: string;
                  url?: string;
                  base64?: string;
                  saved_illustration?: unknown;
                };
                saved_illustration?: boolean;
                error?: string;
              };
              if (r.success === false) {
                setError(r.error || 'AI 配图生成失败，请重试');
                return;
              }
              const inner = r.data || {};
              const imageUrl =
                inner.image_url ||
                inner.url ||
                (inner.base64
                  ? inner.base64.startsWith('data:')
                    ? inner.base64
                    : `data:image/png;base64,${inner.base64}`
                  : '');
              let boundOk = Boolean(r.saved_illustration || inner.saved_illustration);
              let bindError = '';

              // 无论用户当前停留在哪一章，若后端未完成绑定落盘则兜底调用落盘接口，杜绝跨章漏绑
              if (!boundOk && imageUrl && projectId && chapterId) {
                try {
                  await generateApi.saveChapterIllustration(projectId, chapterId, {
                    image_url: inner.image_url || inner.url,
                    base64: inner.base64,
                  });
                  boundOk = true;
                } catch (saveErr: unknown) {
                  // 落盘失败保留前端预览，但必须明确告知未绑定，避免导出时缺图
                  bindError = getApiErrorMessage(saveErr, '保存配图失败');
                }
                if (isStale()) return;
              }
              const bindFailed = Boolean(chapterId && imageUrl && !boundOk);
              setAiImageUnsavedUrlByChapter((prev) => {
                if (bindFailed) return { ...prev, [chapterKey]: imageUrl };
                if (!(chapterKey in prev)) return prev;
                const next = { ...prev };
                delete next[chapterKey];
                return next;
              });

              if (imageUrl) {
                const histPrompt = promptText || String(task.meta?.prompt || 'AI 配图');
                setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: imageUrl }));
                setAiImageHistoryByChapter((prev) => ({
                  ...prev,
                  [chapterKey]: [
                    { prompt: histPrompt, url: imageUrl, timestamp: Date.now() },
                    ...(prev[chapterKey] || []),
                  ].slice(0, 5),
                }));
              }

              if (projectId) {
                void loadChapters(projectId);
                if (chapterId && boundOk) {
                  void loadChapterIllustrationVersions(projectId, chapterId, reqSeq);
                }
              }
              const isSameChapter = !chapterId || selectedChapterIdRef.current === chapterId;
              if (isSameChapter) {
                if (boundOk) {
                  setChapterHasIllustration(true);
                  if (imageUrl) {
                    setChapterIllustrationUrl(imageUrl);
                  } else if (projectId && chapterId) {
                    void refreshSelectedChapterContent(projectId, chapterId, reqSeq, {
                      preserveDirtyContent: true,
                    });
                  }
                }
                if (bindFailed) {
                  setError(`配图已生成但未保存到本章（${bindError}），请在「章节配图」中点击「重新保存」`);
                } else {
                  setChapterSaveMsg({
                    type: 'success',
                    text: boundOk ? 'AI 配图已生成并绑定到本章' : 'AI 配图生成完成',
                  });
                  setTimeout(() => {
                    if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
                  }, 4000);
                }
              } else if (bindFailed) {
                setError(`后台章节配图已生成但未保存到对应章节（${bindError}），请切回该章在「章节配图」中重新保存`);
              } else {
                setChapterSaveMsg({
                  type: 'success',
                  text: boundOk
                    ? '后台章节 AI 配图已生成并绑定，切回对应章节即可预览'
                    : '后台章节 AI 配图已生成，切回对应章节即可查看',
                });
                setTimeout(() => {
                  if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
                }, 4500);
              }
              return;
            }

            if (task.status === 'failed' || task.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              clearChapterTask();
              if (task.status === 'failed') {
                setError(task.error || 'AI 配图生成失败，请重试');
              } else {
                setChapterSaveMsg({ type: 'error', text: 'AI 配图生成已取消' });
                setTimeout(() => {
                  if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
                }, 3000);
              }
              return;
            }
          } catch {
            if (isStale()) return;
            // 瞬时轮询错误继续重试
          }
        }
        if (!isStale()) {
          clearChapterTask();
          setError('AI 配图生成等待超时，请稍后重试。');
        }
      } finally {
        // 终态或超时分支均已清理状态
      }
    },
    [
      loadChapters,
      loadChapterIllustrationVersions,
      refreshSelectedChapterContent,
      syncAiImageTasksByChapter,
      setChapterAiImageSyncPending,
    ],
  );

  const handleCancelAiImageTask = async (chapterIdOverride?: string) => {
    const targetKey = (chapterIdOverride ?? selectedChapterIdRef.current) || '__project__';
    const currentTask = aiImageTasksByChapterRef.current[targetKey];
    const tid = currentTask?.taskId || null;
    aiImagePollTokensRef.current[targetKey] = (aiImagePollTokensRef.current[targetKey] || 0) + 1;
    setChapterAiImageSyncPending(targetKey, false);
    syncAiImageTasksByChapter((prev) => {
      if (!(targetKey in prev)) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }
  };

  // Core POST SSE streaming helper（支持断线重连 attachOnly，切走章节只释放本地读流绝不取消后台任务）
  const runStreamOnce = useCallback(
    async (
      chapterId: string,
      options: {
        mode: string;
        supplement?: string;
        revisionInstruction?: string;
        useExistingContent?: boolean;
        applyRevisionHistory?: boolean;
        currentContent?: string;
        targetSubNodeIds?: string[];
        attachOnly?: boolean;
        projectIdOverride?: string;
      },
    ): Promise<boolean> => {
      const projectId = options.projectIdOverride || selectedProjectIdRef.current;
      if (!projectId || !chapterId) return false;
      const reqSeq = projectSeqRef.current;
      const reqChapterId = chapterId;
      const reqChapterSeq = chapterLoadSeqRef.current;
      const isProjectStale = () =>
        reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
      const isChapterStale = () =>
        isProjectStale() ||
        reqChapterSeq !== chapterLoadSeqRef.current ||
        selectedChapterIdRef.current !== reqChapterId;

      streamAbortRef.current?.abort();
      const controller = new AbortController();
      streamAbortRef.current = controller;

      expandSeqRef.current += 1;
      activeSseChapterIdRef.current = reqChapterId;
      setActiveSseChapterId(reqChapterId);
      syncActiveChapterTasks((prev) => ({
        ...prev,
        [reqChapterId]: prev[reqChapterId] || '__pending__',
      }));
      setStreamContent('');
      setStreamProgressMessage('');
      setContentDirty(false);
      setManualEditMode(false);
      setActiveToolDrawer((prev) => (prev === 'versions' ? 'none' : prev));
      setPreviewVersionId(null);
      setChapterSaveMsg(null);
      setExpandLoading(false);
      setExpandApplying(false);
      setExpandPreview(null);
      setExpandSelectionRange(null);
      setRewriteDiff(null);
      delete completedRewriteDiffByChapterRef.current[reqChapterId];
      lastStreamSyncRef.current = null;
      setChapterLint(null);
      setError('');

      let succeeded = false;
      let streamError = '';
      let receivedContent = '';
      let boundTaskId: string | null = null;
      let completedTaskId: string | null = null;
      let illustrationSavedInStream = false;
      let streamIllustrationError = '';
      lastStreamWarningRef.current = '';

      const bindChapterTaskId = (tid: string) => {
        if (!tid || isProjectStale()) return;
        boundTaskId = tid;
        syncActiveChapterTasks((prev) => {
          if (!(reqChapterId in prev) && activeSseChapterIdRef.current !== reqChapterId) {
            return prev;
          }
          return { ...prev, [reqChapterId]: tid };
        });
        useTaskStore.getState().notifyTaskStarted({
          task_id: tid,
          task_type: 'chapter_gen',
          project_id: projectId,
          status: 'running',
          progress: 0.05,
          progress_message: '正在生成章节正文...',
          meta: { chapter_id: reqChapterId },
        });
      };

      // 兜底探测：若响应头未触发 onTaskId（例如代理裁剪头），短延迟后从 /api/tasks 补绑定
      if (!options.attachOnly) {
        setTimeout(() => {
          if (isProjectStale() || boundTaskId || succeeded || streamError) return;
          tasksApi
            .list({ project_id: projectId, task_types: ['chapter_gen'] })
            .then((res) => {
              if (isProjectStale() || boundTaskId || succeeded || streamError) return;
              const matched = (res.data?.active_tasks || []).find(
                (t) => String(t.meta?.chapter_id || '') === reqChapterId,
              );
              if (matched?.task_id) {
                boundTaskId = matched.task_id;
                syncActiveChapterTasks((prev) => {
                  if (!(reqChapterId in prev)) return prev;
                  return { ...prev, [reqChapterId]: matched.task_id };
                });
                useTaskStore.getState().notifyTaskStarted(matched);
              }
            })
            .catch(() => undefined);
        }, 450);
      }

      const streamPayload = {
        mode: options.mode,
        ...(options.supplement !== undefined ? { supplement: options.supplement } : {}),
        ...(options.revisionInstruction ? { revision_instruction: options.revisionInstruction } : {}),
        use_existing_content: Boolean(options.useExistingContent),
        apply_revision_history: options.applyRevisionHistory ?? true,
        ...(options.currentContent !== undefined ? { current_content: options.currentContent } : {}),
        ...(options.targetSubNodeIds && options.targetSubNodeIds.length > 0
          ? { target_sub_node_ids: options.targetSubNodeIds }
          : {}),
        ...(options.attachOnly ? { attach_only: true } : {}),
        enable_illustration: enableIllustration,
        ...(enableIllustration
          ? {
              illustration_provider: aiImageProvider || 'default',
              illustration_size: aiImageSize,
              remove_watermark: removeWatermark,
              ...((aiImagePromptsByChapterRef.current[reqChapterId || '__project__'] || '').trim()
                ? {
                    illustration_prompt: (
                      aiImagePromptsByChapterRef.current[reqChapterId || '__project__'] || ''
                    ).trim(),
                  }
                : {}),
            }
          : {}),
      };

      const streamHandlers = {
        onTaskId: (tid: string) => {
          if (controller.signal.aborted || isProjectStale()) return;
          bindChapterTaskId(tid);
        },
        onProgress: (info: { progress?: number; progress_message?: string }) => {
          if (controller.signal.aborted || isChapterStale()) return;
          const msg = String(info.progress_message || '').trim();
          if (msg) {
            setStreamProgressMessage(msg);
          }
        },
        onChunk: (chunk: string) => {
          if (controller.signal.aborted || isChapterStale()) return;
          receivedContent += chunk;
          setStreamContent((prev) => prev + chunk);
        },
        onReplace: (fullContent: string) => {
          if (controller.signal.aborted || isChapterStale()) return;
          receivedContent = fullContent;
          setStreamContent(fullContent);
        },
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
        }) => {
          if (controller.signal.aborted || isChapterStale()) return;
          succeeded = true;
          if (typeof meta.task_id === 'string' && meta.task_id) {
            completedTaskId = meta.task_id;
          }
          if (meta.illustration_saved) {
            illustrationSavedInStream = true;
            setChapterHasIllustration(true);
          }
          if (typeof meta.illustration_error === 'string' && meta.illustration_error.trim()) {
            streamIllustrationError = meta.illustration_error.trim();
          }
          if (meta.lint && typeof meta.lint === 'object') {
            setChapterLint(meta.lint);
          }
        },
        onError: (err: string) => {
          if (controller.signal.aborted || isChapterStale()) return;
          streamError = err;
        },
      };

      await generateApi.streamChapterPost(
        projectId,
        chapterId,
        streamPayload,
        streamHandlers,
        controller.signal,
      );

      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
      }
      if (activeSseChapterIdRef.current === reqChapterId) {
        activeSseChapterIdRef.current = null;
        if (!isProjectStale()) {
          setActiveSseChapterId(null);
        }
      }

      if (isProjectStale()) {
        return false;
      }

      // 若只是切章/卸载导致的本地 fetch abort，绝不清除 activeChapterTasks（后端仍在跑）
      if (controller.signal.aborted) {
        return false;
      }

      // 后端流已自然结束（done 或 error）：从 activeChapterTasks 移除并消费该任务
      const knownTaskId =
        completedTaskId || boundTaskId || activeChapterTasksRef.current[reqChapterId];
      if (knownTaskId && knownTaskId !== '__pending__') {
        useTaskStore.getState().markTaskConsumed(knownTaskId);
      }
      syncActiveChapterTasks((prev) => {
        if (!(reqChapterId in prev)) return prev;
        const next = { ...prev };
        delete next[reqChapterId];
        return next;
      });

      const syncChapterMetadata = async (syncFullContent: boolean = false) => {
        if (activeSseChapterIdRef.current === reqChapterId || isChapterStale()) return;
        try {
          const detailRes = await generateApi.getChapterContent(projectId, reqChapterId);
          if (activeSseChapterIdRef.current === reqChapterId || isChapterStale()) return;
          const ch = detailRes.data?.chapter;
          if (ch) {
            const versions = Array.isArray(ch.versions) ? ch.versions : [];
            const authoritativeContent =
              typeof ch.content === 'string' && (ch.content.trim() || !receivedContent.trim())
                ? ch.content || ''
                : receivedContent;
            lastStreamSyncRef.current = {
              chapterId: reqChapterId,
              content: authoritativeContent,
              latestVersionId: versions[0]?.id || null,
            };
            if (
              syncFullContent &&
              typeof ch.content === 'string' &&
              (ch.content.trim() || !receivedContent.trim())
            ) {
              setStreamContent(ch.content || '');
              setContentDirty(false);
            }
            if (options.supplement === undefined || succeeded) {
              setChapterSupplement(ch.supplement || '');
            }
            setChapterHints(ch.chapter_hints || null);
            setRevisionHistory(Array.isArray(ch.revision_history) ? ch.revision_history : []);
            setChapterVersions(versions);
            const illUrl = String(
              (ch as typeof ch & { illustration_data_url?: string | null }).illustration_data_url ||
                '',
            );
            if (ch.has_illustration !== undefined || illUrl) {
              setChapterHasIllustration(Boolean(ch.has_illustration || illUrl));
            }
            setChapterIllustrationUrl(illUrl);
          }
        } catch {
          // 静默同步失败不影响已生成的正文
        }
      };

      if (streamError) {
        if (!isChapterStale()) {
          setError(`生成失败：${streamError}`);
        }
        void loadChapters(projectId);
        if (!receivedContent.trim() || options.supplement === undefined) {
          await syncChapterMetadata(!receivedContent.trim());
        }
        return false;
      }

      if (succeeded) {
        if (!isChapterStale()) {
          if (options.supplement !== undefined) {
            setSupplementDirty(false);
          }
          setContentDirty(false);
        }
        await loadChapters(projectId);
        if (isProjectStale()) return true;
        // 流结束后回载权威整章内容与小节完成态（兼容多小节局部定向更新拼接与断线重连）
        await syncChapterMetadata(true);
        void loadChapterSubsections(projectId, reqChapterId, reqSeq, reqChapterSeq);
        // 若开启了 AI 配图但未成功落盘，从后台任务详情读取精确失败原因并显式提示，避免静默吞错
        if (
          !streamIllustrationError &&
          enableIllustration &&
          !illustrationSavedInStream &&
          knownTaskId &&
          knownTaskId !== '__pending__'
        ) {
          try {
            const taskDetailRes = await tasksApi.get(knownTaskId);
            const tData = taskDetailRes.data;
            const metaErr =
              tData?.meta && typeof tData.meta.illustration_error === 'string'
                ? tData.meta.illustration_error.trim()
                : '';
            const resObj = (tData?.result || {}) as {
              illustration_error?: string;
              warnings?: string[];
            };
            const resErr =
              typeof resObj.illustration_error === 'string'
                ? resObj.illustration_error.trim()
                : Array.isArray(resObj.warnings) && resObj.warnings[0]
                  ? String(resObj.warnings[0]).trim()
                  : '';
            streamIllustrationError = metaErr || resErr;
          } catch {
            // 忽略读取任务详情失败
          }
        }
        if (streamIllustrationError && !isChapterStale()) {
          lastStreamWarningRef.current = streamIllustrationError;
          setChapterSaveMsg({
            type: 'error',
            text: `本章正文已生成并自动保存，但 AI 配图生成失败：${streamIllustrationError}`,
          });
        }
        return true;
      }

      if (!receivedContent.trim()) {
        await syncChapterMetadata(true);
      }
      return false;
    },
    [
      enableIllustration,
      aiImageProvider,
      aiImageSize,
      removeWatermark,
      loadChapters,
      syncActiveChapterTasks,
    ],
  );

  const runStreamOnceRef = useRef(runStreamOnce);
  runStreamOnceRef.current = runStreamOnce;

  const recoverProjectTasks = useCallback(
    async (projectId: string, reqSeq: number, snapChapterId?: string) => {
      if (!projectId) return;
      const isStale = () =>
        reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
      try {
        const res = await tasksApi.list({
          project_id: projectId,
          task_types: [
            'outline_gen',
            'structure_gen',
            'score_coverage_check',
            'multi_agent_pipeline',
            'batch_chapter_gen',
            'chapter_gen',
            'chapter_expand',
            'chapter_image_gen',
          ],
        });
        if (isStale()) return;
        const activeList = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
        const latestByType = (res.data?.latest_by_type || {}) as Record<string, TaskSummaryInfo>;
        const { isTaskConsumed, markTaskConsumed } = useTaskStore.getState();

        const activeOutline = activeList.find((t) => t.task_type === 'outline_gen');
        const activeStructure = activeList.find((t) => t.task_type === 'structure_gen');
        const activeCoverage = activeList.find((t) => t.task_type === 'score_coverage_check');
        const activePipeline = activeList.find((t) => t.task_type === 'multi_agent_pipeline');
        const activeBatch = activeList.find((t) => t.task_type === 'batch_chapter_gen');
        const activeChapters = activeList.filter((t) => t.task_type === 'chapter_gen');
        const activeExpand = activeList.find((t) => t.task_type === 'chapter_expand');
        const activeChapterImages = activeList.filter((t) => t.task_type === 'chapter_image_gen');

        let shouldSyncWorkflow = false;

        // 1) 大纲生成任务恢复 / 终态错误回显
        if (activeOutline) {
          if (!requestedTab && !hasGenerateJumpParam && !activeBatch && activeChapters.length === 0) {
            setActiveSection('outline');
          }
          void pollOutlineTask(projectId, activeOutline.task_id, reqSeq, activeOutline);
        } else {
          const latestOutline = latestByType.outline_gen;
          if (latestOutline && !isTaskConsumed(latestOutline.task_id)) {
            if (!latestOutline.success && latestOutline.status !== 'cancelled') {
              setError(latestOutline.error || '目录生成失败，请重试');
            } else if (latestOutline.status === 'completed') {
              shouldSyncWorkflow = true;
            }
            markTaskConsumed(latestOutline.task_id);
          }
        }

        // 2) 一键 7-Agent 智能流水线任务恢复 / gate_blocked & 错误回显
        if (activePipeline) {
          void pollPipelineTask(projectId, activePipeline.task_id, reqSeq, activePipeline);
        } else {
          const latestPipe = latestByType.multi_agent_pipeline;
          if (latestPipe && !isTaskConsumed(latestPipe.task_id)) {
            if (latestPipe.gate_blocked) {
              setShowPipelinePanel(true);
              setPipelineSkipGates(false);
              setPipelineResumeStage(latestPipe.resume_stage || null);
              const resumeLabel = getPipelineStageLabel(latestPipe.resume_stage);
              setPipelineMsg({
                type: 'info',
                text:
                  latestPipe.error ||
                  (latestPipe.resume_stage
                    ? `自动流程已在人工确认节点暂停，确认通过后可点击「从「${resumeLabel}」继续自动生成」。`
                    : '自动流程已在人工确认节点暂停，请确认通过后继续。'),
              });
            } else if (!latestPipe.success && latestPipe.status !== 'cancelled') {
              setShowPipelinePanel(true);
              const firstErr =
                Array.isArray(latestPipe.errors) && latestPipe.errors[0]
                  ? String(
                      (latestPipe.errors[0] as Record<string, unknown>).error ||
                        latestPipe.errors[0],
                    )
                  : '';
              setPipelineMsg({
                type: 'error',
                text: latestPipe.error || firstErr || '全流程自动生成未通过，请查看后重试。',
              });
            } else if (latestPipe.status === 'completed') {
              shouldSyncWorkflow = true;
            }
            markTaskConsumed(latestPipe.task_id);
          }
        }

        // 3) 批量章节生成任务恢复 / 终态回显
        if (activeBatch) {
          setActiveSection('generate');
          void pollBatchTask(projectId, activeBatch.task_id, reqSeq, activeBatch);
        } else {
          const latestBatch = latestByType.batch_chapter_gen;
          if (latestBatch && !isTaskConsumed(latestBatch.task_id)) {
            const batchWarnings = Array.isArray(latestBatch.warnings)
              ? latestBatch.warnings.map((w) => String(w || '').trim()).filter(Boolean)
              : [];
            if (!latestBatch.success && latestBatch.status !== 'cancelled') {
              setError(latestBatch.error || '批量生成部分或全部章节失败，请点击左侧章节重试');
            } else if (latestBatch.status === 'completed') {
              shouldSyncWorkflow = true;
              if (batchWarnings.length > 0) {
                const previewWarn = batchWarnings.slice(0, 2).join('；');
                const moreSuffix =
                  batchWarnings.length > 2 ? ` 等共 ${batchWarnings.length} 条` : '';
                setChapterSaveMsg({
                  type: 'error',
                  text: `后台批量生成正文已完成，但部分章节 AI 配图失败/超时：${previewWarn}${moreSuffix}`,
                });
              }
            }
            markTaskConsumed(latestBatch.task_id);
          }
        }

        // 4) 单章流式生成任务恢复 / 终态回显
        if (activeChapters.length > 0) {
          const nextMap: Record<string, string> = {};
          for (const t of activeChapters) {
            const cid = String(t.meta?.chapter_id || '').trim();
            if (cid) {
              nextMap[cid] = t.task_id;
            }
          }
          syncActiveChapterTasks(nextMap);
          const activeIds = Object.keys(nextMap);
          if (activeIds.length > 0) {
            if (!requestedTab && !hasGenerateJumpParam) {
              setActiveSection('generate');
            }
            const targetFocusId =
              selectedChapterIdRef.current || snapChapterId || '';
            if (targetFocusId && targetFocusId in nextMap) {
              preferredChapterIdRef.current = targetFocusId;
              selectedChapterIdRef.current = targetFocusId;
              setSelectedChapterId(targetFocusId);
              if (activeSseChapterIdRef.current !== targetFocusId) {
                void runStreamOnceRef.current(targetFocusId, {
                  mode: genModeRef.current,
                  attachOnly: true,
                  projectIdOverride: projectId,
                });
              }
            } else if (!targetFocusId) {
              const firstActiveId = activeIds[0];
              preferredChapterIdRef.current = firstActiveId;
              selectedChapterIdRef.current = firstActiveId;
              setSelectedChapterId(firstActiveId);
              if (activeSseChapterIdRef.current !== firstActiveId) {
                void runStreamOnceRef.current(firstActiveId, {
                  mode: genModeRef.current,
                  attachOnly: true,
                  projectIdOverride: projectId,
                });
              }
            }
          }
        } else {
          const latestCh = latestByType.chapter_gen;
          if (latestCh && !isTaskConsumed(latestCh.task_id)) {
            const chWarnings = Array.isArray(latestCh.warnings)
              ? latestCh.warnings.map((w) => String(w || '').trim()).filter(Boolean)
              : [];
            if (!latestCh.success && latestCh.status !== 'cancelled') {
              setError(latestCh.error || '章节生成失败，请重试');
            } else if (latestCh.status === 'completed') {
              shouldSyncWorkflow = true;
              if (chWarnings.length > 0) {
                setChapterSaveMsg({
                  type: 'error',
                  text: `后台章节正文已生成并保存，但 AI 配图生成失败：${chWarnings[0]}`,
                });
              }
            }
            markTaskConsumed(latestCh.task_id);
          }
        }

        // 5) 标准目录骨架异步生成任务恢复 / 终态回显
        if (activeStructure) {
          if (!requestedTab && !hasGenerateJumpParam && !activeBatch && activeChapters.length === 0) {
            setActiveSection('outline');
          }
          setShowTemplateDrawer(true);
          void pollStructureTask(projectId, activeStructure.task_id, reqSeq, activeStructure);
        } else {
          const latestStructure = latestByType.structure_gen;
          if (latestStructure && !isTaskConsumed(latestStructure.task_id)) {
            if (!latestStructure.success && latestStructure.status !== 'cancelled') {
              setError(latestStructure.error || '标准目录骨架应用失败，请重试');
            } else if (latestStructure.status === 'completed') {
              shouldSyncWorkflow = true;
              void loadOutline(projectId);
              void loadChapters(projectId);
              setOutlineSaveMsg({
                type: 'success',
                text: latestStructure.progress_message || '常用章节模板已应用并保存',
              });
            }
            markTaskConsumed(latestStructure.task_id);
          }
        }

        // 6) AI 章节选区改写 / 量化精修任务恢复与对比预览回显
        if (activeExpand) {
          const expandCid = String(activeExpand.meta?.chapter_id || '').trim();
          const activeExpMode = String(
            activeExpand.meta?.mode || activeExpand.meta?.action || 'rewrite',
          ) as ChapterExpandMode;
          if (expandCid) {
            const focusCid = selectedChapterIdRef.current || snapChapterId || '';
            if (focusCid === expandCid) {
              setExpandMode(activeExpMode);
            }
            void pollExpandTask(projectId, expandCid, activeExpand.task_id, reqSeq, activeExpand, null);
          }
        } else {
          const latestExpand = latestByType.chapter_expand;
          if (latestExpand && !isTaskConsumed(latestExpand.task_id)) {
            if (!latestExpand.success && latestExpand.status !== 'cancelled') {
              setError(latestExpand.error || '后台 AI 改写失败，请重试');
              markTaskConsumed(latestExpand.task_id);
            } else if (latestExpand.status === 'completed') {
              try {
                const detailRes = await tasksApi.get(latestExpand.task_id);
                if (isStale()) return;
                const resBody = (detailRes.data?.result || {}) as {
                  success?: boolean;
                  data?: ChapterExpandData & { chapter_id?: string; mode?: string };
                };
                const expData = resBody.data;
                const expCid = String(
                  expData?.chapter_id || latestExpand.meta?.chapter_id || '',
                ).trim();
                const expModeVal = String(
                  expData?.mode || latestExpand.meta?.mode || latestExpand.meta?.action || 'rewrite',
                ) as ChapterExpandMode;
                if (expData && typeof expData.revised === 'string' && expCid) {
                  completedExpandByChapterRef.current[expCid] = {
                    preview: expData,
                    selectionRange: null,
                    mode: expModeVal,
                  };
                  const focusCid = selectedChapterIdRef.current || snapChapterId || '';
                  if (focusCid === expCid) {
                    setExpandPreview(expData);
                    setExpandSelectionRange(null);
                    setExpandMode(expModeVal);
                    setDiffViewMode('changes');
                  }
                }
              } catch {
                // 忽略拉取结果失败
              }
              markTaskConsumed(latestExpand.task_id);
            } else {
              markTaskConsumed(latestExpand.task_id);
            }
          }
        }

        // 7) 单章手动 AI 配图异步任务恢复（支持多章并发全量恢复）/ 刚完成自动回显
        if (activeChapterImages.length > 0) {
          const focusCid = selectedChapterIdRef.current || snapChapterId || '';
          for (const activeImg of activeChapterImages) {
            const imgCid = String(activeImg.meta?.chapter_id || '').trim();
            const imgPromptPreview = String(activeImg.meta?.prompt || '');
            if (!imgCid || focusCid === imgCid) {
              setActiveToolDrawer('illustration');
            }
            void pollAiImageTask(
              projectId,
              imgCid,
              activeImg.task_id,
              reqSeq,
              activeImg,
              imgPromptPreview,
            );
          }
        } else {
          const latestImg = latestByType.chapter_image_gen;
          if (latestImg && !isTaskConsumed(latestImg.task_id)) {
            if (!latestImg.success && latestImg.status !== 'cancelled') {
              setError(latestImg.error || '后台章节 AI 配图生成失败，请重试');
            } else if (latestImg.status === 'completed') {
              void loadChapters(projectId);
              const imgCid = String(latestImg.meta?.chapter_id || '').trim();
              const focusCid = selectedChapterIdRef.current || snapChapterId || '';
              if (imgCid && focusCid === imgCid) {
                void refreshSelectedChapterContent(projectId, imgCid, reqSeq, {
                  preserveDirtyContent: true,
                });
              }
              setChapterSaveMsg({
                type: 'success',
                text: '后台 AI 配图已生成完成并自动绑定到对应章节',
              });
            }
            markTaskConsumed(latestImg.task_id);
          }
        }

        // 8) 评分项漏项 AI 核对异步任务恢复 / 终态回显
        if (activeCoverage) {
          if (!requestedTab && !hasGenerateJumpParam && !activeBatch && activeChapters.length === 0) {
            setActiveSection('outline');
          }
          if (coverageTaskIdRef.current !== activeCoverage.task_id) {
            void pollScoreCoverageTask(projectId, activeCoverage.task_id, reqSeq, activeCoverage);
          }
        } else {
          const latestCoverage = latestByType.score_coverage_check;
          if (latestCoverage && !isTaskConsumed(latestCoverage.task_id)) {
            if (!latestCoverage.success && latestCoverage.status !== 'cancelled') {
              const covErr = latestCoverage.error || '后台评分项 AI 核对失败，请重试';
              setCoverageInfoMsg(covErr);
              if (
                covErr.includes('评分矩阵') ||
                covErr.includes('评分细则') ||
                covErr.includes('招标解读')
              ) {
                setCoverageStatus('no_matrix');
              } else {
                setCoverageStatus('error');
                setError(covErr);
              }
            } else if (latestCoverage.status === 'completed') {
              void loadOutline(projectId);
            }
            markTaskConsumed(latestCoverage.task_id);
          }
        }

        if (shouldSyncWorkflow) {
          void refreshProjects().catch(() => undefined);
        }
      } catch {
        // 静默忽略任务探测失败，不影响主页面加载
      }
    },
    [
      requestedTab,
      hasGenerateJumpParam,
      pollOutlineTask,
      pollPipelineTask,
      pollBatchTask,
      pollStructureTask,
      pollScoreCoverageTask,
      pollExpandTask,
      pollAiImageTask,
      loadOutline,
      loadChapters,
      refreshSelectedChapterContent,
      syncActiveChapterTasks,
      refreshProjects,
    ],
  );

  // 切换项目或挂载时重置局部态、恢复页面快照与后台活跃任务（绝不取消后台任务）
  useEffect(() => {
    projectSeqRef.current += 1;
    const reqSeq = projectSeqRef.current;
    outlinePollTokenRef.current += 1;
    batchPollTokenRef.current += 1;
    structurePollTokenRef.current += 1;
    expandPollTokenRef.current += 1;
    aiImageSessionGenRef.current += 1;
    aiImagePollTokensRef.current = {};
    coverageSeqRef.current += 1;
    coveragePollTokenRef.current += 1;
    coverageTaskIdRef.current = null;
    chaptersReqSeqRef.current += 1;
    chapterLoadSeqRef.current += 1;
    expandSeqRef.current += 1;
    pipelineRunTokenRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    activeSseChapterIdRef.current = null;
    setActiveSseChapterId(null);
    syncActiveChapterTasks({});
    batchTaskIdRef.current = null;
    setBatchTaskId(null);
    setBatchRunning(false);
    setBatchStopping(false);
    setBatchCurrentChapterId(null);
    setBatchActiveChapters([]);
    setBatchProgress(null);
    setStructureTaskId(null);
    setStructureProgress(null);
    setExpandTaskId(null);
    setExpandTaskChapterId(null);
    setExpandProgress(null);
    syncAiImageTasksByChapter({});
    aiImageSyncPendingByChapterRef.current = {};
    setAiImageSyncPendingByChapter({});
    setAiImageResultByChapter({});
    setAiImageUnsavedUrlByChapter({});
    setAiImageHistoryByChapter({});
    setAiImagePromptsByChapter({});
    completedExpandByChapterRef.current = {};
    selectedChapterIdRef.current = '';
    chapterNodeIdMapRef.current = {};
    syntheticOutlineNodeIdsRef.current = new Set();
    usedOutlineNodeIdsRef.current = new Set();
    setPipelineRunning(false);
    setPipelineTaskId(null);
    setPipelineResumeStage(null);
    setLoading(false);
    setOutlineTaskId(null);
    setGeneratingProgress('');
    setExpandLoading(false);
    setExpandApplying(false);

    setError('');
    setOutlineNodes([]);
    setOutlineResult(null);
    setOutlineBasis(null);
    setOutlineDirty(false);
    setOutlineSaving(false);
    setOutlineSaveMsg(null);
    setHasSavedOutline(false);
    setOutlineCoverageStale(false);
    setShowRegenBar(false);
    setOutlineFeedback('');
    setOutlineRewriteRunning(false);
    setDraggingOutlineId(null);
    setOutlineDropIntent(null);
    outlineDropIntentRef.current = null;
    setMoveMenuNodeId(null);
    setOutlineVersions([]);
    setOutlineVersionsLoading(false);
    setShowOutlineVersions(false);
    setPreviewOutlineVersionId(null);
    setRestoringOutlineVersionId(null);
    setEditingNode(null);
    setEditText('');
    setStructureLoadingKey(null);
    setShowOverwriteConfirm(false);
    setOverwriteMsg('');
    setPendingConfirmAction(null);
    setScoreCoverage(null);
    setCoverageStatus('idle');
    setCoverageInfoMsg('');
    setCoverageSyncing(false);
    setCoverageFeedbackMsg('');
    setCoverageTaskId(null);
    setCoverageProgress(null);
    setChapters([]);
    setChaptersLoading(Boolean(selectedProjectId));
    setChaptersLoadedProjectId('');
    setChaptersError('');
    setSelectedChapterId('');
    setContentLoadedChapterId('');
    setExpandedSidebarChapterIds({});
    setSelectedSubsectionId(null);
    pendingSubsectionIdRef.current = null;
    setChapterSubsections([]);
    setSelectedTargetSubNodeIds([]);
    pendingTargetSubNodeIdsRef.current = null;
    setSubsectionContent('');
    setSubsectionDirty(false);
    setSubsectionSaving(false);
    setSubsectionGenerating(false);
    setSubsectionRevisionInstruction('');
    setPendingHighlight(null);
    pendingEditorSelectionRef.current = null;
    pendingJumpIntentRef.current = null;
    lastChapterEffectIdRef.current = '';
    setIllustrationVersionsByChapter({});
    setIllustrationVersionsLoading(false);
    setIllustrationRemoving(false);
    setIllustrationRestoringVersionId(null);
    setAiImageRefinementByChapter({});
    setChapterLoading(false);
    setStreamContent('');
    setStreamProgressMessage('');
    setChapterSupplement('');
    setChapterHints(null);
    setChapterHasIllustration(false);
    setChapterIllustrationUrl('');
    setActiveToolDrawer('none');
    setSupplementCollapsibleOpen(false);
    setEditorSelectionLength(0);
    setRewriteDiff(null);
    setRewriteDiffReverting(false);
    completedRewriteDiffByChapterRef.current = {};
    setContentDirty(false);
    setSupplementDirty(false);
    setManualEditMode(false);
    setChapterSaving(false);
    setSupplementSaving(false);
    setRevisionInstruction('');
    setRevisionHistory([]);
    setChapterVersions([]);
    setApplyRevisionHistory(usePreferencesStore.getState().defaultApplyRevisionHistory);
    setPreviewVersionId(null);
    setRestoringVersionId(null);
    setRevisionBusy(false);
    setChapterSaveMsg(null);
    setPipelineGates([]);
    setPipelineGateNotes({});
    setPipelineGateBusy(null);
    setPipelineProgress(null);
    setPipelineMsg(null);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    setChapterLint(null);

    const snap = selectedProjectId
      ? useTaskStore.getState().getPageSnapshot<{
          activeSection?: 'outline' | 'generate';
          selectedChapterId?: string;
          expandPreview?: ChapterExpandData | null;
          expandSelectionRange?: { start: number; end: number } | null;
          expandMode?: ChapterExpandMode;
          activeToolDrawer?: 'none' | 'hints' | 'supplement' | 'revision' | 'expand' | 'illustration' | 'versions';
          showPipelinePanel?: boolean;
          genMode?: string;
          enableIllustration?: boolean;
          aiImageProvider?: string;
          aiImageSize?: string;
          removeWatermark?: boolean;
          prefsUpdatedAt?: number;
        }>(`generate:${selectedProjectId}`)
      : undefined;

    preferredChapterIdRef.current = requestedChapterId || snap?.selectedChapterId || '';
    restoredExpandRef.current =
      snap?.expandPreview && snap?.selectedChapterId
        ? {
            chapterId: snap.selectedChapterId,
            preview: snap.expandPreview,
            selectionRange: snap.expandSelectionRange || null,
            mode: snap.expandMode,
          }
        : null;

    if (!requestedTab && !hasGenerateJumpParam) {
      setActiveSection(snap?.activeSection === 'generate' ? 'generate' : 'outline');
    }
    const latestPrefs = usePreferencesStore.getState();
    const snapFreshForPrefs = Boolean(snap) && (snap?.prefsUpdatedAt ?? 0) >= latestPrefs.updatedAt;
    if (snapFreshForPrefs) {
      if (snap?.genMode) {
        setGenMode(snap.genMode);
      }
      if (typeof snap?.enableIllustration === 'boolean') {
        setEnableIllustration(snap.enableIllustration);
      }
      if (typeof snap?.aiImageSize === 'string' && snap.aiImageSize) {
        setAiImageSize(snap.aiImageSize);
      }
      if (typeof snap?.removeWatermark === 'boolean') {
        setRemoveWatermark(snap.removeWatermark);
      }
    } else {
      setGenMode(latestPrefs.defaultGenMode);
      setEnableIllustration(latestPrefs.defaultEnableIllustration);
      setAiImageSize(latestPrefs.defaultIllustrationSize || 'landscape_16_9');
      setRemoveWatermark(latestPrefs.defaultRemoveWatermark);
    }
    if (typeof snap?.aiImageProvider === 'string') {
      setAiImageProvider(snap.aiImageProvider);
    }
    if (snap?.activeToolDrawer && !requestedJumpDrawer) {
      if (snap.activeToolDrawer === 'supplement') {
        setActiveToolDrawer('revision');
        setSupplementCollapsibleOpen(true);
      } else if (snap.activeToolDrawer === 'expand') {
        setActiveToolDrawer('revision');
      } else {
        setActiveToolDrawer(snap.activeToolDrawer);
      }
    }
    setShowPipelinePanel(Boolean(snap?.showPipelinePanel));
    snapshotHydratedProjectRef.current = selectedProjectId;

    if (selectedProjectId) {
      void loadPipelineGates(selectedProjectId);
      void loadChapters(selectedProjectId);
      void loadOutline(selectedProjectId);
      void recoverProjectTasks(selectedProjectId, reqSeq, requestedChapterId || snap?.selectedChapterId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProjectId]);

  // 轻量视图快照持久化（切去其他页再回来保持子页签、当前章节、扩写预览与 AI 配图设置）
  useEffect(() => {
    if (!selectedProjectId || snapshotHydratedProjectRef.current !== selectedProjectId) return;
    useTaskStore.getState().setPageSnapshot(`generate:${selectedProjectId}`, {
      activeSection,
      selectedChapterId,
      expandPreview,
      expandSelectionRange,
      expandMode,
      activeToolDrawer,
      showPipelinePanel,
      genMode,
      enableIllustration,
      aiImageProvider,
      aiImageSize,
      removeWatermark,
      prefsUpdatedAt: usePreferencesStore.getState().updatedAt,
    });
  }, [
    selectedProjectId,
    activeSection,
    selectedChapterId,
    expandPreview,
    expandSelectionRange,
    expandMode,
    activeToolDrawer,
    showPipelinePanel,
    genMode,
    enableIllustration,
    aiImageProvider,
    aiImageSize,
    removeWatermark,
  ]);

  // 后台监控已切走的单章生成任务，完成后自动刷新左侧目录状态
  const detachedChapterTaskCount = useMemo(
    () =>
      Object.keys(activeChapterTasks).filter((cid) => cid !== activeSseChapterId).length,
    [activeChapterTasks, activeSseChapterId],
  );

  useEffect(() => {
    if (!selectedProjectId || detachedChapterTaskCount === 0) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const timer = setInterval(() => {
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      tasksApi
        .list({ project_id: projectId, task_types: ['chapter_gen'] })
        .then((res) => {
          if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
          const activeList = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
          const stillActive: Record<string, string> = {};
          for (const t of activeList) {
            const cid = String(t.meta?.chapter_id || '').trim();
            if (cid) stillActive[cid] = t.task_id;
          }
          // 保留本地刚发起尚未被列表扫到的当前 SSE 章节
          if (activeSseChapterIdRef.current && !(activeSseChapterIdRef.current in stillActive)) {
            const localTid = activeChapterTasksRef.current[activeSseChapterIdRef.current];
            if (localTid) {
              stillActive[activeSseChapterIdRef.current] = localTid;
            }
          }
          const prevIds = Object.keys(activeChapterTasksRef.current);
          const finishedIds = prevIds.filter((cid) => !(cid in stillActive));
          if (finishedIds.length > 0) {
            syncActiveChapterTasks(stillActive);
            void loadChapters(projectId);
            if (
              selectedChapterIdRef.current &&
              finishedIds.includes(selectedChapterIdRef.current)
            ) {
              void refreshSelectedChapterContent(projectId, selectedChapterIdRef.current, reqSeq);
            }
            const latestCh = res.data?.latest_by_type?.chapter_gen;
            if (
              latestCh &&
              !useTaskStore.getState().isTaskConsumed(latestCh.task_id)
            ) {
              const chWarnings = Array.isArray(latestCh.warnings)
                ? latestCh.warnings.map((w) => String(w || '').trim()).filter(Boolean)
                : [];
              if (!latestCh.success && latestCh.status !== 'cancelled') {
                setError(latestCh.error || '后台章节生成失败');
              } else if (latestCh.status === 'completed' && chWarnings.length > 0) {
                setChapterSaveMsg({
                  type: 'error',
                  text: `后台章节正文已生成并保存，但 AI 配图生成失败：${chWarnings[0]}`,
                });
              }
              useTaskStore.getState().markTaskConsumed(latestCh.task_id);
            }
          }
        })
        .catch(() => undefined);
    }, 2500);
    return () => clearInterval(timer);
  }, [
    selectedProjectId,
    detachedChapterTaskCount,
    syncActiveChapterTasks,
    loadChapters,
    refreshSelectedChapterContent,
  ]);

  // 响应跨页整改直达 URL 参数（?tab=generate&chapterId=...&chapterTitle=...&subNodeId=...&highlight=...&drawer=supplement|revision&revision=...）
  useEffect(() => {
    if (
      !requestedTab &&
      !requestedDrawer &&
      !requestedChapterId &&
      !requestedChapterTitle &&
      !requestedSubNodeId &&
      !requestedHighlight &&
      !requestedRevision
    ) {
      return;
    }
    const wantsGenerate = hasGenerateJumpParam;
    if (!wantsGenerate) {
      if (requestedTab) {
        setActiveSection('outline');
      }
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('tab');
      nextParams.delete('drawer');
      nextParams.delete('chapterId');
      nextParams.delete('chapterTitle');
      nextParams.delete('subNodeId');
      nextParams.delete('highlight');
      nextParams.delete('revision');
      setSearchParams(nextParams, { replace: true });
      return;
    }
    if (!selectedProjectId || chaptersLoading || chaptersLoadedProjectId !== selectedProjectId) {
      return;
    }
    if (chapters.length > 0) {
      setActiveSection('generate');
      const matched = matchChapterForJump(chapters, {
        chapterId: requestedChapterId,
        chapterTitle: requestedChapterTitle,
        subNodeId: requestedSubNodeId,
      });
      const targetChapter =
        matched.chapter ||
        chapters.find((c) => c.id === selectedChapterIdRef.current) ||
        chapters[0] ||
        null;
      const targetChapterId = targetChapter?.id || '';
      const resolvedSubNodeId = matched.subNodeId || (requestedSubNodeId || null);
      const targetDrawer = requestedJumpDrawer;

      if (targetChapterId) {
        const isSwitchingChapter = targetChapterId !== selectedChapterIdRef.current;
        const chapterEffectPending =
          isSwitchingChapter || lastChapterEffectIdRef.current !== targetChapterId;
        const resolvedDrawer = targetDrawer || (resolvedSubNodeId ? 'revision' : null);
        if (resolvedSubNodeId) {
          // 跨页 URL 跳转携带 ?subNodeId=... 时，自动展开对应大章的左侧小节树便于直观回显勾选范围
          setExpandedSidebarChapterIds((prev) => ({ ...prev, [targetChapterId]: true }));
        }
        if (chapterEffectPending) {
          // 缓存一次性跳转意图，防止 selectedChapterId 加载/切换 useEffect 把刚打开的抽屉和预填意见清空
          pendingJumpIntentRef.current = {
            chapterId: targetChapterId,
            drawer: resolvedDrawer,
            revision: requestedRevision || undefined,
            subNodeId: resolvedSubNodeId,
          };
          if (isSwitchingChapter) {
            preferredChapterIdRef.current = '';
            selectedChapterIdRef.current = targetChapterId;
            setSelectedChapterId(targetChapterId);
          }
        } else {
          pendingJumpIntentRef.current = null;
          setSelectedSubsectionId(null);
          if (resolvedSubNodeId) {
            setSelectedTargetSubNodeIds([resolvedSubNodeId]);
          }
        }
        if (requestedRevision) {
          setRevisionInstruction(requestedRevision);
          if (resolvedSubNodeId) {
            setSubsectionRevisionInstruction(requestedRevision);
          }
        }
        if (resolvedDrawer) {
          if (resolvedDrawer === 'supplement') {
            setSupplementCollapsibleOpen(true);
            setActiveToolDrawer('revision');
          } else {
            setActiveToolDrawer('revision');
          }
        }
        if (requestedHighlight) {
          setPendingHighlight({
            chapterId: targetChapterId,
            marker: requestedHighlight,
            subNodeId: resolvedSubNodeId || undefined,
          });
        }
      }
    } else {
      setActiveSection('outline');
    }
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('tab');
    nextParams.delete('drawer');
    nextParams.delete('chapterId');
    nextParams.delete('chapterTitle');
    nextParams.delete('subNodeId');
    nextParams.delete('highlight');
    nextParams.delete('revision');
    setSearchParams(nextParams, { replace: true });
  }, [
    requestedTab,
    requestedDrawer,
    requestedJumpDrawer,
    hasGenerateJumpParam,
    requestedChapterId,
    requestedChapterTitle,
    requestedSubNodeId,
    requestedHighlight,
    requestedRevision,
    selectedProjectId,
    chapters,
    chaptersLoading,
    chaptersLoadedProjectId,
    chapterSubsections,
    loadChapterSubsections,
    searchParams,
    setSearchParams,
  ]);

  const applyEditorSelectionAndScroll = useCallback(
    (el: HTMLTextAreaElement, text: string, start: number, end: number) => {
      el.focus();
      el.setSelectionRange(start, end);
      const style = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
      const fontSize = style ? parseFloat(style.fontSize) || 15 : 15;
      const parsedLineHeight = style ? parseFloat(style.lineHeight) : NaN;
      const lineHeightPx =
        Number.isFinite(parsedLineHeight) && parsedLineHeight > 0 ? parsedLineHeight : fontSize * 1.625;
      const paddingTopPx = style ? parseFloat(style.paddingTop) || 12 : 12;
      const paddingX = style
        ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
        : 32;
      const usableWidth = Math.max(120, (el.clientWidth || 640) - paddingX);
      const charsPerLine = Math.max(16, Math.floor(usableWidth / (fontSize * 0.85)));
      el.scrollTop = computeTextareaHighlightScrollTop(text, start, {
        lineHeightPx,
        clientHeightPx: el.clientHeight || 420,
        paddingTopPx,
        scrollHeightPx: el.scrollHeight,
        charsPerLine,
      });
    },
    [],
  );

  // 消费来自导出页/审查页的一次性高亮定位：正文就绪后切入编辑态、选中目标文本并自动滚动到命中行
  useEffect(() => {
    if (!pendingHighlight) return;
    if (selectedChapterId !== pendingHighlight.chapterId) return;
    if (contentLoadedChapterId !== pendingHighlight.chapterId) return;
    if (chapterLoading || isSelectedChapterStreaming) return;
    if (pendingHighlight.subNodeId && selectedSubsectionId !== pendingHighlight.subNodeId) {
      return;
    }
    const marker = pendingHighlight.marker;
    const activeText =
      pendingHighlight.subNodeId && selectedSubsectionId === pendingHighlight.subNodeId
        ? subsectionContent
        : streamContent;
    setPendingHighlight(null);
    if (!marker || !activeText) return;
    let idx = activeText.indexOf(marker);
    if (idx < 0) {
      idx = activeText.toLowerCase().indexOf(marker.toLowerCase());
    }
    if (idx < 0) return;
    pendingEditorSelectionRef.current = { start: idx, end: idx + marker.length, content: activeText };
    if (manualEditMode && manualEditorRef.current) {
      const el = manualEditorRef.current;
      pendingEditorSelectionRef.current = null;
      requestAnimationFrame(() => {
        applyEditorSelectionAndScroll(el, activeText, idx, idx + marker.length);
      });
    } else {
      setManualEditMode(true);
    }
  }, [
    pendingHighlight,
    selectedChapterId,
    selectedSubsectionId,
    contentLoadedChapterId,
    chapterLoading,
    isSelectedChapterStreaming,
    streamContent,
    subsectionContent,
    manualEditMode,
    applyEditorSelectionAndScroll,
  ]);

  // 切入编辑态后执行待处理的编辑器选区聚焦与自动滚屏（仅消费一次）
  useEffect(() => {
    if (!manualEditMode || !pendingEditorSelectionRef.current) return;
    const el = manualEditorRef.current;
    if (!el) return;
    const { start, end, content } = pendingEditorSelectionRef.current;
    pendingEditorSelectionRef.current = null;
    const textForScroll = content ?? (selectedSubsectionId ? subsectionContent : streamContent);
    requestAnimationFrame(() => {
      applyEditorSelectionAndScroll(el, textForScroll, start, end);
    });
  }, [
    manualEditMode,
    selectedChapterId,
    selectedSubsectionId,
    streamContent,
    subsectionContent,
    applyEditorSelectionAndScroll,
  ]);

  // 打开章节配图抽屉时自动拉取后端本地持久化的多版本历史配图（防旧签名 URL 过期）
  useEffect(() => {
    if (activeToolDrawer !== 'illustration' || !selectedProjectId || !selectedChapterId) return;
    void loadChapterIllustrationVersions(selectedProjectId, selectedChapterId, projectSeqRef.current);
  }, [activeToolDrawer, selectedProjectId, selectedChapterId, loadChapterIllustrationVersions]);

  // 退出编辑态时自动关闭企业信息快捷插入菜单
  useEffect(() => {
    if (!manualEditMode && showPlaceholderMenu) {
      setShowPlaceholderMenu(false);
    }
  }, [showPlaceholderMenu, manualEditMode]);

  // 视口切换回桌面端时自动收起手机端章节目录抽屉
  useEffect(() => {
    if (!isMobile && mobileChapterDrawerOpen) {
      setMobileChapterDrawerOpen(false);
    }
  }, [isMobile, mobileChapterDrawerOpen]);

  // 选中章节即自动加载正文、补充说明、多轮修改记忆、历史版本及关联招标要点；若该章正在后台生成则自动挂回实时流
  useEffect(() => {
    // 切换到了另一章节时，仅断开旧章的本地 SSE 读流（绝不取消后端任务！）
    if (activeSseChapterIdRef.current && activeSseChapterIdRef.current !== selectedChapterId) {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      activeSseChapterIdRef.current = null;
      setActiveSseChapterId(null);
    }

    if (!selectedProjectId || !selectedChapterId) {
      lastChapterEffectIdRef.current = '';
      chapterLoadSeqRef.current += 1;
      expandSeqRef.current += 1;
      setExpandLoading(false);
      setExpandApplying(false);
      setChapterSaving(false);
      setSupplementSaving(false);
      setRevisionBusy(false);
      setStreamContent('');
      setStreamProgressMessage('');
      setChapterSupplement('');
      setChapterHints(null);
      setChapterHasIllustration(false);
      setChapterIllustrationUrl('');
      setRevisionHistory([]);
      setChapterVersions([]);
      setActiveToolDrawer('none');
      setPreviewVersionId(null);
      setRestoringVersionId(null);
      setContentDirty(false);
      setSupplementDirty(false);
      setExpandPreview(null);
      setExpandSelectionRange(null);
      setChapterLint(null);
      setContentLoadedChapterId('');
      setChapterLoading(false);
      return;
    }
    if (selectedChapterIdRef.current !== selectedChapterId) {
      return;
    }

    // 若新选中的章节正在后台单章流式生成中：
    if (selectedChapterId in activeChapterTasksRef.current) {
      lastChapterEffectIdRef.current = selectedChapterId;
      const streamingPendingTargets =
        pendingTargetSubNodeIdsRef.current &&
        pendingTargetSubNodeIdsRef.current.chapterId === selectedChapterId
          ? pendingTargetSubNodeIdsRef.current.ids
          : null;
      if (streamingPendingTargets !== null) {
        pendingTargetSubNodeIdsRef.current = null;
        setSelectedTargetSubNodeIds(streamingPendingTargets);
      }
      const streamingJumpIntent =
        pendingJumpIntentRef.current && pendingJumpIntentRef.current.chapterId === selectedChapterId
          ? pendingJumpIntentRef.current
          : null;
      if (streamingJumpIntent) {
        pendingJumpIntentRef.current = null;
        if (streamingJumpIntent.subNodeId && streamingPendingTargets === null) {
          setSelectedTargetSubNodeIds([streamingJumpIntent.subNodeId]);
        }
        if (streamingJumpIntent.revision) {
          setRevisionInstruction(streamingJumpIntent.revision);
          setSubsectionRevisionInstruction(streamingJumpIntent.revision);
        }
        if (streamingJumpIntent.drawer) {
          if (streamingJumpIntent.drawer === 'supplement') {
            setSupplementCollapsibleOpen(true);
            setActiveToolDrawer('revision');
          } else {
            setActiveToolDrawer('revision');
          }
        }
      }
      if (activeSseChapterIdRef.current === selectedChapterId) {
        return;
      }
      const reqProjectId = selectedProjectId;
      const reqChapterId = selectedChapterId;
      const reqProjSeq = projectSeqRef.current;
      const reqSeq = ++chapterLoadSeqRef.current;
      // 加载本章关联要点/补充说明/版本等元信息（不覆盖流式正文），并挂回实时 SSE 流
      generateApi
        .getChapterContent(reqProjectId, reqChapterId)
        .then((res) => {
          if (
            reqProjSeq !== projectSeqRef.current ||
            reqSeq !== chapterLoadSeqRef.current ||
            selectedProjectIdRef.current !== reqProjectId ||
            selectedChapterIdRef.current !== reqChapterId
          ) {
            return;
          }
          const ch = res.data?.chapter;
          const illUrl = String(
            (ch as (typeof ch & { illustration_data_url?: string | null }) | undefined)
              ?.illustration_data_url || '',
          );
          setChapterSupplement(ch?.supplement || '');
          setChapterHints(ch?.chapter_hints || null);
          setChapterHasIllustration(Boolean(ch?.has_illustration || illUrl));
          setChapterIllustrationUrl(illUrl);
          setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
          setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
        })
        .catch(() => undefined);
      void runStreamOnceRef.current(reqChapterId, {
        mode: genModeRef.current,
        attachOnly: true,
        projectIdOverride: reqProjectId,
      });
      return;
    }

    const reqProjectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    lastChapterEffectIdRef.current = reqChapterId;
    const reqProjSeq = projectSeqRef.current;
    const reqSeq = ++chapterLoadSeqRef.current;
    expandSeqRef.current += 1;
    // 读取并消费匹配当前目标章的一次性跨页跳转意图，防止把 URL 刚打开的抽屉与预填修改意见误清空
    const jumpIntent =
      pendingJumpIntentRef.current && pendingJumpIntentRef.current.chapterId === reqChapterId
        ? pendingJumpIntentRef.current
        : null;
    if (jumpIntent) {
      pendingJumpIntentRef.current = null;
    }
    const pendingTargets =
      pendingTargetSubNodeIdsRef.current &&
      pendingTargetSubNodeIdsRef.current.chapterId === reqChapterId
        ? pendingTargetSubNodeIdsRef.current.ids
        : null;
    if (pendingTargets !== null) {
      pendingTargetSubNodeIdsRef.current = null;
    }
    // 立即清空上一章内容，防止串章显示
    setContentLoadedChapterId('');
    setSelectedSubsectionId(null);
    setChapterSubsections([]);
    setSelectedTargetSubNodeIds(
      pendingTargets ?? (jumpIntent?.subNodeId ? [jumpIntent.subNodeId] : []),
    );
    setSubsectionContent('');
    setSubsectionDirty(false);
    setSubsectionSaving(false);
    setSubsectionGenerating(false);
    setSubsectionRevisionInstruction(jumpIntent?.revision || '');
    setStreamContent('');
    setStreamProgressMessage('');
    setChapterSupplement('');
    setChapterHints(null);
    setChapterHasIllustration(false);
    setChapterIllustrationUrl('');
    setRevisionHistory([]);
    setChapterVersions([]);
    if (jumpIntent?.revision) {
      setRevisionInstruction(jumpIntent.revision);
    }
    setApplyRevisionHistory(usePreferencesStore.getState().defaultApplyRevisionHistory);
    setPreviewVersionId(null);
    setRestoringVersionId(null);
    setContentDirty(false);
    setSupplementDirty(false);
    setManualEditMode(false);
    setChapterSaving(false);
    setSupplementSaving(false);
    setRevisionBusy(false);
    setChapterSaveMsg(null);
    setExpandApplying(false);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    setEditorSelectionLength(0);
    setRewriteDiff(completedRewriteDiffByChapterRef.current[reqChapterId] || null);
    setRewriteDiffReverting(false);
    setDiffViewMode('changes');
    setChapterLint(null);
    const hasCachedBgExpand = Boolean(completedExpandByChapterRef.current[reqChapterId]);
    if (jumpIntent?.drawer === 'supplement') {
      setSupplementCollapsibleOpen(true);
    } else {
      setSupplementCollapsibleOpen(false);
    }
    setActiveToolDrawer((prev) => {
      const resolved = resolveToolDrawerAfterChapterSwitch(prev, {
        pendingJumpDrawer: jumpIntent?.drawer || null,
        hasCompletedExpand: hasCachedBgExpand,
      });
      return resolved === 'supplement' || resolved === 'expand' ? 'revision' : resolved;
    });
    setChapterLoading(true);

    generateApi
      .getChapterContent(reqProjectId, reqChapterId)
      .then((res) => {
        if (
          reqProjSeq !== projectSeqRef.current ||
          reqSeq !== chapterLoadSeqRef.current ||
          selectedProjectIdRef.current !== reqProjectId ||
          selectedChapterIdRef.current !== reqChapterId ||
          activeSseChapterIdRef.current === reqChapterId
        ) {
          return;
        }
        const ch = res.data?.chapter;
        const illUrl = String(
          (ch as (typeof ch & { illustration_data_url?: string | null }) | undefined)
            ?.illustration_data_url || '',
        );
        setStreamContent(ch?.content || '');
        setContentLoadedChapterId(reqChapterId);
        setChapterSupplement(ch?.supplement || '');
        setChapterHints(ch?.chapter_hints || null);
        setChapterHasIllustration(Boolean(ch?.has_illustration || illUrl));
        setChapterIllustrationUrl(illUrl);
        setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
        setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
        setContentDirty(false);
        setSupplementDirty(false);
        void loadChapterSubsections(reqProjectId, reqChapterId, reqProjSeq, reqSeq);
        // 若从快照或后台异步改写缓存恢复了当前章节的对比预览，同步还原
        const cachedBgExpand = completedExpandByChapterRef.current[reqChapterId];
        if (cachedBgExpand) {
          setExpandPreview(cachedBgExpand.preview);
          setExpandSelectionRange(cachedBgExpand.selectionRange);
          setExpandMode(cachedBgExpand.mode || 'rewrite');
        } else if (restoredExpandRef.current && restoredExpandRef.current.chapterId === reqChapterId) {
          setExpandPreview(restoredExpandRef.current.preview);
          setExpandSelectionRange(restoredExpandRef.current.selectionRange);
          if (restoredExpandRef.current.mode) {
            setExpandMode(restoredExpandRef.current.mode);
          }
          restoredExpandRef.current = null;
        }
      })
      .catch((e: unknown) => {
        if (
          reqProjSeq !== projectSeqRef.current ||
          reqSeq !== chapterLoadSeqRef.current ||
          selectedProjectIdRef.current !== reqProjectId ||
          selectedChapterIdRef.current !== reqChapterId
        ) {
          return;
        }
        setError(getApiErrorMessage(e, '加载章节内容失败'));
      })
      .finally(() => {
        if (
          reqProjSeq === projectSeqRef.current &&
          reqSeq === chapterLoadSeqRef.current &&
          selectedProjectIdRef.current === reqProjectId &&
          selectedChapterIdRef.current === reqChapterId
        ) {
          setChapterLoading(false);
        }
      });
  }, [selectedProjectId, selectedChapterId]);

  const handleGenerateOutline = async (options?: { feedback?: string }) => {
    if (!selectedProjectId || loading || outlineGenCheckingRef.current) return;
    outlineGenCheckingRef.current = true;
    setOutlineGenChecking(true);
    try {
      await prepareGenerateOutline(options);
    } finally {
      outlineGenCheckingRef.current = false;
      setOutlineGenChecking(false);
    }
  };

  const prepareGenerateOutline = async (options?: { feedback?: string }) => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const feedbackText = typeof options?.feedback === 'string' ? options.feedback.trim() : '';
    const isRewrite = Boolean(feedbackText);
    // 若当前项目已有大纲生成任务在后台运行，直接接续轮询，不误弹“覆盖现有大纲”确认框
    if (loading) return;
    try {
      const taskRes = await tasksApi.list({
        project_id: projectId,
        task_types: ['outline_gen'],
      });
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      const runningOutline = (taskRes.data?.active_tasks || []).find(
        (t) => t.task_type === 'outline_gen',
      );
      if (runningOutline) {
        await pollOutlineTask(projectId, runningOutline.task_id, reqSeq, runningOutline);
        return;
      }
    } catch {
      // 探测失败不阻断后续流程
    }
    try {
      const outlineRes = await generateApi.getOutline(projectId);
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      if (outlineRes.data?.has_outline) {
        const chapRes = await generateApi.listChapters(projectId);
        if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
        const genCount = (chapRes.data?.chapters || []).filter(
          (c) => (isChapterCompleted(c.status) || c.status === 'partial') && (c.word_count || 0) > 0,
        ).length;
        const feedbackPreview =
          feedbackText.length > 100 ? `${feedbackText.slice(0, 100)}...` : feedbackText;
        setPendingConfirmAction({ type: 'generate_outline', feedback: feedbackText });
        setOverwriteMsg(
          isRewrite
            ? genCount > 0
              ? `当前项目已有一版目录，其中 ${genCount} 个章节已生成正文/草稿。\n系统将基于当前编辑器中的最新目录按您的要求重新生成调整：\n「${feedbackPreview}」\n\n未涉及的章节、二三级子节及已生成正文将按稳定节点 ID 自动保留，且生成前会自动备份当前目录到「历史版本」。\n\n确定要重新生成吗？`
              : `系统将基于当前编辑器中的最新目录按您的要求重新生成调整：\n「${feedbackPreview}」\n\n未涉及章节与子节将原样保留，且生成前会自动备份当前目录到「历史版本」，确定继续吗？`
            : genCount > 0
              ? `当前项目已有一版目录，其中 ${genCount} 个章节已生成正文/草稿。\n重新生成将覆盖现有目录（旧版会自动存入「历史版本」），标题发生变化的章节其正文可能被清除。\n\n确定要重新生成吗？`
              : '当前项目已有一版目录，重新生成将覆盖它（旧版会自动备份至「历史版本」）。\n\n确定要继续吗？',
        );
        setShowOverwriteConfirm(true);
        return;
      }
    } catch {
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      // 状态检查失败时不阻断生成流程
    }
    if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
    await doGenerateOutline({ feedback: feedbackText });
  };

  const doGenerateOutline = async (options?: { feedback?: string }) => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;

    const feedbackText = typeof options?.feedback === 'string' ? options.feedback.trim() : '';
    const hasFeedback = Boolean(feedbackText);
    const mode = outlineModeRef.current;
    const latestOutlineNodes = hasFeedback ? flushInlineOutlineEdit() : outlineNodes;
    const isRewrite = hasFeedback && latestOutlineNodes.length > 0;

    setShowRegenBar(false);
    setLoading(true);
    setOutlineRewriteRunning(isRewrite);
    setError('');
    setOutlineSaveMsg(null);
    setOutlineBasis(null);
    setGeneratingProgress(
      isRewrite
        ? '提交按意见重写任务...'
        : hasFeedback
          ? '提交按要求生成任务...'
          : '提交生成任务...',
    );

    try {
      const payload = hasFeedback
        ? {
            mode,
            feedback: feedbackText,
            ...(latestOutlineNodes.length > 0
              ? { current_outline: serializeOutlineForRewrite(latestOutlineNodes) }
              : {}),
          }
        : undefined;
      const submitRes = await api.post(
        `/generate/${projectId}/outline?mode=${encodeURIComponent(mode)}`,
        payload,
      );
      if (isStale()) return;
      const taskId = submitRes.data?.task_id;
      const effectiveRewrite = Boolean(
        latestOutlineNodes.length > 0 ? (submitRes.data?.rewritten ?? isRewrite) : false,
      );
      if (!taskId) {
        const chapterCount = extractOutlineChapterCount(submitRes.data);
        processOutlineResult(projectId, submitRes.data, reqSeq, {
          resetCoverage: true,
        });
        void refreshChapterNodeIdMap(projectId, reqSeq);
        void loadOutlineVersions(projectId);
        void loadPipelineGates(projectId);
        setOutlineRewriteRunning(false);
        if (hasFeedback) {
          setOutlineFeedback('');
        }
        setOutlineSaveMsg({
          type: 'success',
          text: effectiveRewrite
            ? `已按修改意见重写目录并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`
            : hasFeedback
              ? `已按您的要求生成标书目录并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`
              : `已重新生成标书目录并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`,
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
        }, 5000);
        return;
      }
      await pollOutlineTask(
        projectId,
        taskId,
        reqSeq,
        {
          task_id: taskId,
          task_type: 'outline_gen',
          status: submitRes.data?.status || 'pending',
          progress: 0.05,
          progress_message: effectiveRewrite
            ? '正在按修改意见重写标书目录，请耐心等待（约 1-3 分钟）...'
            : hasFeedback
              ? '正在按您的要求生成标书目录，请耐心等待（约 1-3 分钟）...'
              : '目录生成中，请耐心等待（约 1-3 分钟）...',
          meta: { rewritten: effectiveRewrite, hasFeedback },
        },
        effectiveRewrite,
      );
    } catch (e: unknown) {
      if (isStale()) return;
      setGeneratingProgress('');
      setError(getApiErrorMessage(e, isRewrite ? '按意见重写目录失败' : '目录生成失败'));
      setLoading(false);
      setOutlineRewriteRunning(false);
    }
  };

  /**
   * 模拟后端 sync_chapters_from_outline 的稳定节点 ID 绝对优先规则：
   * 1. 带真实 node.id 的新节点仅允许与 chapterNodeIdMapRef 中同 old_nid 的既有章节匹配；
   *    有 old_nid 的既有章节绝不降级标题匹配，带新 id 的节点绝不继承旧章节；
   * 2. 仅当既有章节确实无 old_nid 且目标节点也无真实 id（历史无 ID 节点）时才按标题队列保守匹配；
   * 返回保存 targetNodes 后将被永久删除的已生成正文/草稿章节。
   */
  const findChaptersLostByOutline = useCallback(
    (targetNodes: OutlineNode[], matchByNodeId: boolean = true): ChapterInfo[] => {
      const withContent = chapters.filter(
        (c) => (isChapterCompleted(c.status) || c.status === 'partial') && (c.word_count || 0) > 0,
      );
      if (withContent.length === 0) return [];

      const savedMap = chapterNodeIdMapRef.current;
      const syntheticIds = syntheticOutlineNodeIdsRef.current;

      const remainingByNodeId = new Map<string, ChapterInfo[]>();
      const legacyWithoutIdByTitle = new Map<string, ChapterInfo[]>();
      for (const ch of chapters) {
        const oldNid = normalizeRawOutlineNodeId(savedMap[ch.id]);
        if (oldNid) {
          const list = remainingByNodeId.get(oldNid) || [];
          list.push(ch);
          remainingByNodeId.set(oldNid, list);
        } else {
          const t = (ch.title || '').trim();
          const list = legacyWithoutIdByTitle.get(t) || [];
          list.push(ch);
          legacyWithoutIdByTitle.set(t, list);
        }
      }

      const matchedChapterIds = new Set<string>();
      const matchedNodeIndexes = new Set<number>();

      // 第一遍：稳定节点 ID 绝对优先
      if (matchByNodeId && remainingByNodeId.size > 0) {
        targetNodes.forEach((node, idx) => {
          const rawNid = syntheticIds.has(node.id) ? '' : normalizeRawOutlineNodeId(node.id);
          if (!rawNid) return;
          const queue = remainingByNodeId.get(rawNid);
          while (queue && queue.length > 0) {
            const cand = queue.shift()!;
            if (!matchedChapterIds.has(cand.id)) {
              matchedChapterIds.add(cand.id);
              matchedNodeIndexes.add(idx);
              break;
            }
          }
        });
      }

      // 第二遍：仅对双无 ID 历史节点做保守标题兼容匹配
      if (legacyWithoutIdByTitle.size > 0) {
        targetNodes.forEach((node, idx) => {
          if (matchedNodeIndexes.has(idx)) return;
          const rawNid = syntheticIds.has(node.id) ? '' : normalizeRawOutlineNodeId(node.id);
          if (rawNid) return;
          const t = (node.title || '').trim();
          const queue = legacyWithoutIdByTitle.get(t);
          while (queue && queue.length > 0) {
            const cand = queue.shift()!;
            if (!matchedChapterIds.has(cand.id)) {
              matchedChapterIds.add(cand.id);
              matchedNodeIndexes.add(idx);
              break;
            }
          }
        });
      }

      return withContent.filter((ch) => !matchedChapterIds.has(ch.id));
    },
    [chapters],
  );

  // 将标准目录库接口返回的 flatSections 转换为树形 OutlineNode[]（兼容扁平 1~4 级与嵌套 children）
  const parseStructureSectionsToNodes = (
    flatSections: Array<Record<string, unknown>>,
    structureType: string,
  ): OutlineNode[] => {
    const roots: OutlineNode[] = [];
    let lastLevel1: OutlineNode | null = null;
    let lastLevel2: OutlineNode | null = null;
    let lastLevel3: OutlineNode | null = null;
    const toNode = (s: Record<string, unknown>, idx: number, fallbackLevel: number): OutlineNode => {
      const level = Math.min(MAX_OUTLINE_LEVEL, Math.max(1, Number(s.level ?? fallbackLevel)));
      const rawChildren = Array.isArray(s.children)
        ? (s.children as Array<Record<string, unknown>>)
        : [];
      const rawIdPrefix =
        typeof s.id === 'string' && s.id.trim() ? `tpl_${s.id.trim()}` : `tpl_${structureType}`;
      const node: OutlineNode = {
        id: allocateOutlineNodeId(rawIdPrefix, outlineNodes),
        title: String(s.title ?? '').trim() || `标准章节 ${idx + 1}`,
        level,
        children: rawChildren.map((child, childIdx) => toNode(child, childIdx, level + 1)),
        status: 'pending',
        chapter_type: typeof s.chapter_type === 'string' ? s.chapter_type : undefined,
        is_volume: typeof s.is_volume === 'boolean' ? s.is_volume : undefined,
        format_locked: typeof s.format_locked === 'boolean' ? s.format_locked : undefined,
        page_target: typeof s.page_target === 'number' ? s.page_target : undefined,
      };
      return node;
    };
    flatSections.forEach((s, idx) => {
      const node = toNode(s, idx, 1);
      if (node.level <= 1 || !lastLevel1) {
        node.level = 1;
        roots.push(node);
        lastLevel1 = node;
        lastLevel2 = null;
        lastLevel3 = null;
      } else if (node.level === 2 || !lastLevel2) {
        node.level = 2;
        lastLevel1.children.push(node);
        lastLevel2 = node;
        lastLevel3 = null;
      } else if (node.level === 3 || !lastLevel3) {
        node.level = 3;
        lastLevel2.children.push(node);
        lastLevel3 = node;
      } else {
        node.level = MAX_OUTLINE_LEVEL;
        lastLevel3.children.push(node);
      }
    });
    return roots;
  };

  const commitReplaceStructureTemplate = async (
    structureType: string,
    tplLabel: string,
    nextNodes: OutlineNode[],
  ) => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;

    setStructureLoadingKey(`${structureType}:replace`);
    setError('');
    try {
      const hadSyntheticIds = syntheticOutlineNodeIdsRef.current.size > 0;
      const payloadNodes = prepareOutlineNodesForSave(nextNodes, syntheticOutlineNodeIdsRef.current);
      setOutlineNodes(nextNodes);
      setOutlineDirty(true);
      setOutlineResult(null);
      setOutlineBasis(null);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
      await generateApi.saveOutline(projectId, payloadNodes);
      if (isStale()) return;
      setOutlineDirty(false);
      outlineDirtyRef.current = false;
      setHasSavedOutline(true);
      collectOutlineNodeIds(nextNodes, usedOutlineNodeIdsRef.current);
      await loadChapters(projectId);
      if (isStale()) return;
      await refreshChapterNodeIdMap(projectId, reqSeq, {
        syncPersistedNodes: hadSyntheticIds,
      });
      if (isStale()) return;
      void loadOutlineVersions(projectId);
      void loadPipelineGates(projectId);
      coverageSeqRef.current += 1;
      coveragePollTokenRef.current += 1;
      coverageTaskIdRef.current = null;
      setCoverageTaskId(null);
      setCoverageProgress(null);
      setScoreCoverage(null);
      setCoverageStatus('idle');
      setOutlineCoverageStale(false);

      setOutlineSaveMsg({
        type: 'success',
        text: `已使用「${tplLabel}」替换目录并自动保存（共 ${nextNodes.length} 章）`,
      });
      setTimeout(() => {
        if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
      }, 4500);
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineDirty(true);
      setError(getApiErrorMessage(e, '替换目录并保存失败'));
    } finally {
      if (!isStale()) {
        setStructureLoadingKey(null);
      }
    }
  };

  const handleCancelStructureTask = async () => {
    const tid = structureTaskId;
    structurePollTokenRef.current += 1;
    setStructureTaskId(null);
    setStructureLoadingKey(null);
    setStructureProgress(null);
    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }
  };

  const startStructureTask = async (structureType: string, mode: 'append' | 'replace') => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const tplLabel = STRUCTURE_TEMPLATES.find((t) => t.key === structureType)?.label || structureType;
    setStructureLoadingKey(`${structureType}:${mode}`);
    setError('');
    try {
      const res =
        mode === 'replace'
          ? await api.post<{
              task_id?: string;
              status?: string;
              data?: Record<string, unknown>;
            }>(
              `/generate/${projectId}/structure/${structureType}`,
              { apply_mode: 'replace' },
              { params: { async_mode: true }, timeout: 300000 },
            )
          : await generateApi.generateStructure(projectId, structureType, { asyncMode: true });
      if (isStale()) return;

      const taskId = (res.data as { task_id?: string } | undefined)?.task_id;
      if (taskId) {
        void pollStructureTask(projectId, taskId, reqSeq, {
          task_id: taskId,
          task_type: 'structure_gen',
          status:
            ((res.data as { status?: string } | undefined)?.status as BackgroundTaskResponse['status']) ||
            'pending',
          progress: 0.1,
          progress_message: `已提交「${tplLabel}」目录骨架任务，正在后台生成并自动保存...`,
          meta: {
            structure_type: structureType,
            structure_label: tplLabel,
            apply_mode: mode,
          },
        });
        return;
      }

      // 兼容旧版同步响应兜底
      const payload = res.data?.data as Record<string, unknown> | undefined;
      const structures = payload?.structures as
        | Record<string, { sections?: Array<Record<string, unknown>> }>
        | undefined;
      const flatSections = structures?.[structureType]?.sections;
      if (!Array.isArray(flatSections) || flatSections.length === 0) {
        setError(`「${tplLabel}」目录骨架返回为空，请稍后重试`);
        setStructureLoadingKey(null);
        return;
      }
      const templateRoots = parseStructureSectionsToNodes(flatSections, structureType);
      if (mode === 'replace') {
        await commitReplaceStructureTemplate(structureType, tplLabel, templateRoots);
        return;
      }
      let nextNodes: OutlineNode[];
      let addedCount = templateRoots.length;
      if (outlineNodes.length > 0) {
        const existingTitles = collectOutlineTitles(outlineNodes);
        const nonDupRoots = templateRoots.filter(
          (node) => !existingTitles.has(node.title.trim().toLowerCase()),
        );
        addedCount = nonDupRoots.length;
        if (addedCount === 0) {
          setOutlineSaveMsg({
            type: 'success',
            text: `「${tplLabel}」中的章节均已在目录中，无需重复追加`,
          });
          setStructureLoadingKey(null);
          return;
        }
        nextNodes = [...outlineNodes, ...nonDupRoots];
      } else {
        nextNodes = templateRoots;
      }
      const hadSyntheticIds = syntheticOutlineNodeIdsRef.current.size > 0;
      const payloadNodes = prepareOutlineNodesForSave(nextNodes, syntheticOutlineNodeIdsRef.current);
      setOutlineNodes(nextNodes);
      setOutlineDirty(true);
      clearOutlineResultCoverage();
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
      await generateApi.saveOutline(projectId, payloadNodes);
      if (isStale()) return;
      setOutlineDirty(false);
      outlineDirtyRef.current = false;
      setHasSavedOutline(true);
      collectOutlineNodeIds(nextNodes, usedOutlineNodeIdsRef.current);
      await loadChapters(projectId);
      if (isStale()) return;
      await refreshChapterNodeIdMap(projectId, reqSeq, {
        syncPersistedNodes: hadSyntheticIds,
      });
      if (isStale()) return;
      void loadOutlineVersions(projectId);
      void loadPipelineGates(projectId);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
      setOutlineSaveMsg({
        type: 'success',
        text: `已从「${tplLabel}」目录库追加 ${addedCount} 个章节并自动保存`,
      });
      setStructureLoadingKey(null);
    } catch (e: unknown) {
      if (isStale()) return;
      setStructureLoadingKey(null);
      setError(getApiErrorMessage(e, '应用标准目录模板失败'));
    }
  };

  const handleApplyStructureTemplate = async (structureType: string, mode: 'append' | 'replace') => {
    if (!selectedProjectId || structureLoadingKey) return;
    const tplLabel = STRUCTURE_TEMPLATES.find((t) => t.key === structureType)?.label || structureType;
    if (mode === 'replace' && outlineNodes.length > 0) {
      const generatedCount = chapters.filter(
        (c) => (isChapterCompleted(c.status) || c.status === 'partial') && (c.word_count || 0) > 0,
      ).length;
      setPendingConfirmAction({
        type: 'replace_structure_async',
        structureType,
        tplLabel,
      });
      setOverwriteMsg(
        generatedCount > 0
          ? `确定要使用常用章节模板「${tplLabel}」替换当前目录吗？\n\n当前项目已有 ${outlineNodes.length} 个一级章节（含 ${generatedCount} 个已生成正文/草稿的章节），替换后不匹配的旧章节将被清除。如需保留现有章节，请改用「追加到末尾」。`
          : `确定要使用常用章节模板「${tplLabel}」完全覆盖现有目录（当前有 ${outlineNodes.length} 个一级章节）吗？\n如需保留现有章节，请改用「追加到末尾」。`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    await startStructureTask(structureType, mode);
  };

  // 从评分覆盖表补齐单个缺失项 -> 有父章建议时优先作为子节点插入对应父章下，否则追加为一级章，立即保存并重算覆盖率
  const handleAddCoverageSection = async (item: CoverageAddItem) => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const cleanTitle = item.title.trim();
    if (!cleanTitle) return;
    const existing = collectOutlineTitles(outlineNodes);
    if (existing.has(cleanTitle.toLowerCase())) {
      setCoverageFeedbackMsg(`目录中已存在「${cleanTitle}」，无需重复添加。`);
      return;
    }

    const prevRate = parseCoverageRate(scoreCoverage);
    const parentTarget = resolveSuggestedParentNode(
      outlineNodes,
      item.suggestedParentId,
      item.suggestedParentTitle,
    );
    const newNode: OutlineNode = {
      id: allocateOutlineNodeId('cov', outlineNodes),
      title: cleanTitle,
      level: parentTarget ? Math.min(MAX_OUTLINE_LEVEL, parentTarget.depth + 1) : 1,
      children: [],
      score_mapping: item.scoreItem ? [item.scoreItem] : undefined,
      status: 'pending',
    };
    const updatedNodes = parentTarget
      ? addChildNode(outlineNodes, parentTarget.node.id, newNode)
      : [...outlineNodes, newNode];
    if (parentTarget) {
      setCollapsedOutlineIds((prev) => ({ ...prev, [parentTarget.node.id]: false }));
    }
    const hadSyntheticIds = syntheticOutlineNodeIdsRef.current.size > 0;
    const payloadNodes = prepareOutlineNodesForSave(updatedNodes, syntheticOutlineNodeIdsRef.current);
    setOutlineNodes(updatedNodes);
    setOutlineDirty(true);
    setCoverageSyncing(true);
    setCoverageFeedbackMsg('');
    setError('');
    try {
      const nextPayload = await evaluateCoverage(projectId, payloadNodes, true, false, true, true);
      if (isStale()) return;
      if (!nextPayload) {
        setOutlineDirty(true);
        setError('补齐章节并保存目录未完成，请点击「保存目录修改」重试');
        return;
      }
      clearOutlineResultCoverage();
      setOutlineDirty(false);
      outlineDirtyRef.current = false;
      setHasSavedOutline(true);
      collectOutlineNodeIds(updatedNodes, usedOutlineNodeIdsRef.current);
      await loadChapters(projectId);
      if (isStale()) return;
      await refreshChapterNodeIdMap(projectId, reqSeq, {
        syncPersistedNodes: hadSyntheticIds,
      });
      if (isStale()) return;
      void loadPipelineGates(projectId);
      const nextRate = parseCoverageRate(nextPayload);
      const rateDelta =
        prevRate !== null && nextRate !== null && prevRate !== nextRate
          ? `，覆盖率已提升：${prevRate}% → ${nextRate}%`
          : nextRate !== null
          ? `，当前覆盖率 ${nextRate}%`
          : '';
      setCoverageFeedbackMsg(
        parentTarget
          ? `已将子节「${cleanTitle}」挂入《${parentTarget.node.title}》并自动保存同步目录${rateDelta}`
          : `已补齐章节「${cleanTitle}」并自动保存同步目录${rateDelta}`,
      );
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineDirty(true);
      setCoverageFeedbackMsg('');
      setError(getApiErrorMessage(e, '补齐章节并更新覆盖率失败，变更尚未保存，请点击「保存目录修改」重试'));
    } finally {
      if (!isStale()) {
        setCoverageSyncing(false);
      }
    }
  };

  // 一键补齐全部缺失项 -> 优先按父章归属建议插入子节点，其余追加为一级章，立即保存并重算覆盖率
  const handleAddAllUncoveredSections = async (items: CoverageAddItem[]) => {
    if (!selectedProjectId || items.length === 0) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const existing = collectOutlineTitles(outlineNodes);
    let updatedNodes = outlineNodes;
    let addedCount = 0;
    let addedUnderParentCount = 0;
    const expandedParentIds: string[] = [];

    items.forEach((item) => {
      const cleanTitle = item.title.trim();
      const key = cleanTitle.toLowerCase();
      if (!cleanTitle || existing.has(key)) return;
      existing.add(key);
      const parentTarget = resolveSuggestedParentNode(
        updatedNodes,
        item.suggestedParentId,
        item.suggestedParentTitle,
      );
      const newNode: OutlineNode = {
        id: allocateOutlineNodeId('cov', updatedNodes),
        title: cleanTitle,
        level: parentTarget ? Math.min(MAX_OUTLINE_LEVEL, parentTarget.depth + 1) : 1,
        children: [],
        score_mapping: item.scoreItem ? [item.scoreItem] : undefined,
        status: 'pending',
      };
      if (parentTarget) {
        updatedNodes = addChildNode(updatedNodes, parentTarget.node.id, newNode);
        expandedParentIds.push(parentTarget.node.id);
        addedUnderParentCount += 1;
      } else {
        updatedNodes = [...updatedNodes, newNode];
      }
      addedCount += 1;
    });

    if (addedCount === 0) {
      setCoverageFeedbackMsg('所有缺失评分项均已在目录中。');
      return;
    }

    if (expandedParentIds.length > 0) {
      setCollapsedOutlineIds((prev) => {
        const next = { ...prev };
        expandedParentIds.forEach((pid) => {
          next[pid] = false;
        });
        return next;
      });
    }

    const prevRate = parseCoverageRate(scoreCoverage);
    const hadSyntheticIds = syntheticOutlineNodeIdsRef.current.size > 0;
    const payloadNodes = prepareOutlineNodesForSave(updatedNodes, syntheticOutlineNodeIdsRef.current);
    setOutlineNodes(updatedNodes);
    setOutlineDirty(true);
    setCoverageSyncing(true);
    setCoverageFeedbackMsg('');
    setError('');
    try {
      const nextPayload = await evaluateCoverage(projectId, payloadNodes, true, false, true, true);
      if (isStale()) return;
      if (!nextPayload) {
        setOutlineDirty(true);
        setError('批量补齐章节并保存目录未完成，请点击「保存目录修改」重试');
        return;
      }
      clearOutlineResultCoverage();
      setOutlineDirty(false);
      outlineDirtyRef.current = false;
      setHasSavedOutline(true);
      collectOutlineNodeIds(updatedNodes, usedOutlineNodeIdsRef.current);
      await loadChapters(projectId);
      if (isStale()) return;
      await refreshChapterNodeIdMap(projectId, reqSeq, {
        syncPersistedNodes: hadSyntheticIds,
      });
      if (isStale()) return;
      void loadPipelineGates(projectId);
      const nextRate = parseCoverageRate(nextPayload);
      const rateDelta =
        prevRate !== null && nextRate !== null && prevRate !== nextRate
          ? `，覆盖率实时提升：${prevRate}% → ${nextRate}%`
          : nextRate !== null
          ? `，当前覆盖率 ${nextRate}%`
          : '';
      setCoverageFeedbackMsg(
        addedUnderParentCount > 0
          ? `已一键补齐 ${addedCount} 个缺漏项（其中 ${addedUnderParentCount} 项已挂入对应父章）并自动保存目录${rateDelta}`
          : `已一键补齐 ${addedCount} 个缺失章节并自动保存目录${rateDelta}`,
      );
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineDirty(true);
      setCoverageFeedbackMsg('');
      setError(getApiErrorMessage(e, '批量补齐缺失章节失败，变更尚未保存，请点击「保存目录修改」重试'));
    } finally {
      if (!isStale()) {
        setCoverageSyncing(false);
      }
    }
  };

  const flushInlineOutlineEdit = (): OutlineNode[] => {
    if (!editingNode) return outlineNodes;
    const cleaned = editText.trim();
    let nextNodes = outlineNodes;
    if (cleaned) {
      nextNodes = updateNodeTitle(outlineNodes, editingNode, cleaned);
      setOutlineNodes(nextNodes);
      setOutlineDirty(true);
    }
    setEditingNode(null);
    setEditText('');
    return nextNodes;
  };

  const doSaveOutline = async (nodesOverride?: OutlineNode[]) => {
    const nodesToSave = nodesOverride ?? outlineNodes;
    if (!selectedProjectId || nodesToSave.length === 0) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setOutlineSaving(true);
    setError('');
    try {
      const hadSyntheticIds = syntheticOutlineNodeIdsRef.current.size > 0;
      const payloadNodes = prepareOutlineNodesForSave(
        nodesToSave,
        syntheticOutlineNodeIdsRef.current,
      );
      await generateApi.saveOutline(projectId, payloadNodes);
      if (isStale()) return;
      clearOutlineResultCoverage();
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
      setOutlineDirty(false);
      outlineDirtyRef.current = false;
      setHasSavedOutline(true);
      collectOutlineNodeIds(nodesToSave, usedOutlineNodeIdsRef.current);
      setOutlineSaveMsg({ type: 'success', text: '目录已保存，章节列表已同步' });
      await loadChapters(projectId);
      if (isStale()) return;
      await refreshChapterNodeIdMap(projectId, reqSeq, {
        syncPersistedNodes: hadSyntheticIds,
      });
      if (isStale()) return;
      void loadOutlineVersions(projectId);
      void loadPipelineGates(projectId);
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineSaveMsg({ type: 'error', text: getApiErrorMessage(e, '目录保存失败') });
    } finally {
      if (!isStale()) {
        setOutlineSaving(false);
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
        }, 4000);
      }
    }
  };

  const handleSaveOutline = async () => {
    if (!selectedProjectId || outlineNodes.length === 0) return;
    const effectiveNodes = flushInlineOutlineEdit();
    const lostChapters = findChaptersLostByOutline(effectiveNodes, true);
    if (lostChapters.length > 0) {
      setPendingConfirmAction({ type: 'save_outline', nodes: effectiveNodes });
      setOverwriteMsg(
        `保存当前目录将永久删除以下 ${lostChapters.length} 个已生成正文/草稿的章节（含补充说明、历史版本与配图）：\n${formatLostChaptersList(lostChapters)}\n\n删除后无法恢复，确定要继续保存吗？`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    await doSaveOutline(effectiveNodes);
  };

  const handleAddRootOutlineNode = () => {
    const baseNodes = flushInlineOutlineEdit();
    const newId = allocateOutlineNodeId('new', baseNodes);
    const newNode: OutlineNode = {
      id: newId,
      title: '新章节',
      level: 1,
      children: [],
      status: 'pending',
    };
    setOutlineNodes([...baseNodes, newNode]);
    setOutlineDirty(true);
    setEditingNode(newId);
    setEditText('新章节');
    setTimeout(() => {
      outlineBottomAddRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 40);
  };

  // Outline tree mutation helpers
  const updateNodeTitle = (nodes: OutlineNode[], nodeId: string, newTitle: string): OutlineNode[] =>
    nodes.map((node) => {
      if (node.id === nodeId) return { ...node, title: newTitle };
      if (node.children) return { ...node, children: updateNodeTitle(node.children, nodeId, newTitle) };
      return node;
    });

  const removeNode = (nodes: OutlineNode[], nodeId: string): OutlineNode[] =>
    nodes
      .filter((node) => node.id !== nodeId)
      .map((node) => ({
        ...node,
        children: node.children ? removeNode(node.children, nodeId) : [],
      }));

  const addChildNode = (nodes: OutlineNode[], parentId: string, child: OutlineNode): OutlineNode[] =>
    nodes.map((node) => {
      if (node.id === parentId) return { ...node, children: [...(node.children || []), child] };
      if (node.children) return { ...node, children: addChildNode(node.children, parentId, child) };
      return node;
    });

  const handleSaveEdit = (nodeId: string) => {
    const cleaned = editText.trim();
    if (cleaned) {
      setOutlineNodes((prev) => updateNodeTitle(prev, nodeId, cleaned));
      setOutlineDirty(true);
    }
    setEditingNode(null);
    setEditText('');
  };

  const handleCancelEdit = () => {
    setEditingNode(null);
    setEditText('');
  };

  // Manual save of chapter supplement
  const handleSaveSupplement = async () => {
    if (!selectedProjectId || !selectedChapterId) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setSupplementSaving(true);
    setError('');
    try {
      const res = await generateApi.saveChapterContent(projectId, reqChapterId, {
        supplement: chapterSupplement,
      });
      if (isProjectStale()) return;
      if (!isChapterStale()) {
        const savedCh = res.data?.chapter;
        if (Array.isArray(savedCh?.versions)) {
          setChapterVersions(savedCh.versions);
        }
        if (Array.isArray(savedCh?.revision_history)) {
          setRevisionHistory(savedCh.revision_history);
        }
        setSupplementDirty(false);
        setChapterSaveMsg({ type: 'success', text: '本章补充说明已保存' });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 3500);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (isChapterStale()) return;
      setChapterSaveMsg({ type: 'error', text: getApiErrorMessage(e, '保存补充说明失败') });
    } finally {
      if (!isChapterStale()) {
        setSupplementSaving(false);
      }
    }
  };

  // Manual save of chapter content (and supplement together)
  const handleSaveChapterContent = async () => {
    if (!selectedProjectId || !selectedChapterId) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const contentLen = streamContent.trim().length;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setChapterSaving(true);
    setError('');
    try {
      const res = await generateApi.saveChapterContent(projectId, reqChapterId, {
        content: streamContent,
        supplement: chapterSupplement,
      });
      if (isProjectStale()) return;
      if (!isChapterStale()) {
        const savedCh = res.data?.chapter;
        if (Array.isArray(savedCh?.versions)) {
          setChapterVersions(savedCh.versions);
        }
        if (Array.isArray(savedCh?.revision_history)) {
          setRevisionHistory(savedCh.revision_history);
        }
        setContentDirty(false);
        setSupplementDirty(false);
        void loadChapterSubsections(projectId, reqChapterId, reqSeq, reqChapterSeq);
        setChapterSaveMsg({
          type: 'success',
          text: `正文修改已保存（共 ${contentLen} 字）`,
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 3500);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (isChapterStale()) return;
      setChapterSaveMsg({ type: 'error', text: getApiErrorMessage(e, '保存正文失败') });
    } finally {
      if (!isChapterStale()) {
        setChapterSaving(false);
      }
    }
  };

  // 删除单条历史修改建议记忆
  const handleDeleteRevision = async (revisionId: string) => {
    if (!selectedProjectId || !selectedChapterId || isCurrentChapterStreaming || revisionBusy) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setRevisionBusy(true);
    setError('');
    try {
      const res = await generateApi.deleteChapterRevision(
        projectId,
        reqChapterId,
        revisionId,
      );
      if (isProjectStale()) return;
      if (!isChapterStale()) {
        setRevisionHistory(Array.isArray(res.data?.revision_history) ? res.data.revision_history : []);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (isChapterStale()) return;
      setError(getApiErrorMessage(e, '删除历史修改建议失败'));
    } finally {
      if (!isChapterStale()) {
        setRevisionBusy(false);
      }
    }
  };

  // 清空本章全部历史修改建议记忆
  const handleClearRevisions = async () => {
    if (!selectedProjectId || !selectedChapterId || isCurrentChapterStreaming || revisionBusy) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setRevisionBusy(true);
    setError('');
    try {
      const res = await generateApi.clearChapterRevisions(projectId, reqChapterId);
      if (isProjectStale()) return;
      if (!isChapterStale()) {
        setRevisionHistory(Array.isArray(res.data?.revision_history) ? res.data.revision_history : []);
        setChapterSaveMsg({
          type: 'success',
          text: '已清空本章历史修改建议',
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 3500);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (isChapterStale()) return;
      setError(getApiErrorMessage(e, '清空历史修改建议失败'));
    } finally {
      if (!isChapterStale()) {
        setRevisionBusy(false);
      }
    }
  };

  // 一键回退至所选历史版本快照（仅当前正在生成的章禁用，查看其他已完成章随时可用）
  const handleRestoreVersion = async (versionId: string, skipDirtyCheck: boolean = false) => {
    if (!selectedProjectId || !selectedChapterId || isCurrentChapterStreaming || restoringVersionId) return;
    if (!skipDirtyCheck && contentDirty) {
      openConfirmDialog(
        { type: 'restore_version', versionId },
        '本章正文有未保存的修改，回退后这些修改将被覆盖，且不会进入历史版本。\n\n确定要放弃修改并回退到所选版本吗？',
      );
      return;
    }
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setRestoringVersionId(versionId);
    setError('');
    try {
      const res = await generateApi.restoreChapterVersion(
        projectId,
        reqChapterId,
        versionId,
      );
      if (isProjectStale()) return;
      if (!isChapterStale()) {
        const ch = res.data?.chapter;
        if (ch) {
          setStreamContent(ch.content || '');
          setChapterVersions(Array.isArray(ch.versions) ? ch.versions : []);
          if (Array.isArray(ch.revision_history)) {
            setRevisionHistory(ch.revision_history);
          }
          if (ch.has_illustration !== undefined) {
            setChapterHasIllustration(Boolean(ch.has_illustration));
          }
        }
        setContentDirty(false);
        setSubsectionDirty(false);
        setPreviewVersionId(null);
        delete completedRewriteDiffByChapterRef.current[reqChapterId];
        setRewriteDiff(null);
        void loadChapterSubsections(projectId, reqChapterId, reqSeq, reqChapterSeq);
        setChapterSaveMsg({
          type: 'success',
          text: '已回退至所选历史版本（回退前的正文也已自动备份，可随时切回）',
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 5000);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (isChapterStale()) return;
      setError(getApiErrorMessage(e, '回退历史版本失败'));
    } finally {
      if (!isChapterStale()) {
        setRestoringVersionId(null);
      }
    }
  };

  const handleDismissRewriteDiff = () => {
    if (selectedChapterId) {
      delete completedRewriteDiffByChapterRef.current[selectedChapterId];
    }
    setRewriteDiff(null);
  };

  const handleRevertRewriteDiff = async () => {
    if (!selectedProjectId || !selectedChapterId || !rewriteDiff || rewriteDiffReverting) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const targetDiff = rewriteDiff;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setRewriteDiffReverting(true);
    setError('');
    try {
      if (targetDiff.scope === 'single_subsection' && targetDiff.subNodeId) {
        const res = await api.put<{
          success?: boolean;
          chapter?: ChapterInfo & {
            content?: string;
            versions?: ChapterVersionItem[];
            revision_history?: RevisionHistoryItem[];
          };
          subsection?: ParsedSubsectionItem | null;
          subsections?: ParsedSubsectionItem[];
        }>(
          `/generate/${projectId}/content/${reqChapterId}/subsection/${encodeURIComponent(targetDiff.subNodeId)}`,
          { content: targetDiff.original },
        );
        if (isProjectStale()) return;
        if (!isChapterStale()) {
          const savedCh = res.data?.chapter;
          if (savedCh) {
            setStreamContent(savedCh.content || '');
            if (Array.isArray(savedCh.versions)) setChapterVersions(savedCh.versions);
            if (Array.isArray(savedCh.revision_history)) setRevisionHistory(savedCh.revision_history);
          }
          if (Array.isArray(res.data?.subsections)) {
            setChapterSubsections(res.data.subsections);
          }
          if (selectedSubsectionIdRef.current === targetDiff.subNodeId) {
            setSubsectionContent(res.data?.subsection?.content ?? targetDiff.original);
            setSubsectionDirty(false);
          }
          setContentDirty(false);
          delete completedRewriteDiffByChapterRef.current[reqChapterId];
          setRewriteDiff(null);
          setChapterSaveMsg({
            type: 'success',
            text: '已回退至重新生成前的小节原稿',
          });
          setTimeout(() => {
            if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
              setChapterSaveMsg(null);
            }
          }, 4000);
        }
        await loadChapters(projectId);
        return;
      }

      const matchedBackup =
        (targetDiff.backupVersionId
          ? chapterVersions.find((v) => v.id === targetDiff.backupVersionId)
          : undefined) || chapterVersions[0];
      const canUseVersionRestore = Boolean(
        matchedBackup && (matchedBackup.content || '').trim() === targetDiff.original.trim(),
      );

      if (canUseVersionRestore && matchedBackup) {
        const res = await generateApi.restoreChapterVersion(projectId, reqChapterId, matchedBackup.id);
        if (isProjectStale()) return;
        if (!isChapterStale()) {
          const ch = res.data?.chapter;
          if (ch) {
            setStreamContent(ch.content || targetDiff.original);
            setChapterVersions(Array.isArray(ch.versions) ? ch.versions : []);
            if (Array.isArray(ch.revision_history)) setRevisionHistory(ch.revision_history);
            if (ch.has_illustration !== undefined) setChapterHasIllustration(Boolean(ch.has_illustration));
          } else {
            setStreamContent(targetDiff.original);
          }
        }
      } else {
        const res = await generateApi.saveChapterContent(projectId, reqChapterId, {
          content: targetDiff.original,
          supplement: chapterSupplement,
        });
        if (isProjectStale()) return;
        if (!isChapterStale()) {
          const savedCh = res.data?.chapter;
          setStreamContent(savedCh?.content ?? targetDiff.original);
          if (Array.isArray(savedCh?.versions)) setChapterVersions(savedCh.versions);
          if (Array.isArray(savedCh?.revision_history)) setRevisionHistory(savedCh.revision_history);
        }
      }

      if (!isChapterStale()) {
        setContentDirty(false);
        setSubsectionDirty(false);
        delete completedRewriteDiffByChapterRef.current[reqChapterId];
        setRewriteDiff(null);
        void loadChapterSubsections(projectId, reqChapterId, reqSeq, reqChapterSeq);
        setChapterSaveMsg({
          type: 'success',
          text: '已回退至重新生成前的原稿（新版也已自动留存至历史版本）',
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 4000);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (!isChapterStale()) {
        setError(getApiErrorMessage(e, '回退原稿失败，请重试'));
      }
    } finally {
      if (!isChapterStale()) {
        setRewriteDiffReverting(false);
      }
    }
  };

  const handleStreamGenerate = async (
    chapterId: string,
    opts?: {
      revisionInstruction?: string;
      useExistingContent?: boolean;
      targetSubNodeIds?: string[];
    },
  ) => {
    if (!selectedProjectId || !chapterId || batchRunning) return;
    if (chapterId in activeChapterTasksRef.current || activeSseChapterIdRef.current === chapterId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const trimmedRevision = opts?.revisionInstruction?.trim() || '';
    const targetSubIds = Array.isArray(opts?.targetSubNodeIds)
      ? opts.targetSubNodeIds.map((id) => id.trim()).filter(Boolean)
      : [];
    const preGenerateContent =
      selectedChapterIdRef.current === chapterId ? streamContentRef.current : '';
    const hasExisting = Boolean(preGenerateContent.trim());
    const effectiveUseExisting =
      opts?.useExistingContent !== undefined
        ? opts.useExistingContent
        : (Boolean(trimmedRevision) || targetSubIds.length > 0) && hasExisting;
    const existingOrDraft =
      (effectiveUseExisting || contentDirty || targetSubIds.length > 0) && hasExisting
        ? preGenerateContent
        : undefined;
    const ok = await runStreamOnce(chapterId, {
      mode: genMode,
      supplement: chapterSupplement,
      revisionInstruction: trimmedRevision || undefined,
      useExistingContent: effectiveUseExisting,
      applyRevisionHistory,
      currentContent: existingOrDraft,
      targetSubNodeIds: targetSubIds.length > 0 ? targetSubIds : undefined,
    });
    if (ok && reqSeq === projectSeqRef.current && selectedProjectIdRef.current === projectId) {
      const synced =
        lastStreamSyncRef.current?.chapterId === chapterId ? lastStreamSyncRef.current : null;
      const nextContent =
        synced?.content ??
        (selectedChapterIdRef.current === chapterId ? streamContentRef.current : '');
      const nextDiff: ChapterRewriteDiff | null =
        hasExisting && nextContent.trim() && nextContent.trim() !== preGenerateContent.trim()
          ? {
              chapterId,
              original: preGenerateContent,
              revised: nextContent,
              backupVersionId: synced?.latestVersionId || null,
              scope: targetSubIds.length > 0 ? 'subsections' : 'chapter',
              label:
                targetSubIds.length > 0
                  ? `已选 ${targetSubIds.length} 个小节重新生成对比`
                  : '重新生成对比',
              instruction: trimmedRevision || undefined,
            }
          : null;
      if (nextDiff) {
        completedRewriteDiffByChapterRef.current[chapterId] = nextDiff;
      }

      if (
        reqChapterSeq === chapterLoadSeqRef.current &&
        selectedChapterIdRef.current === chapterId
      ) {
        if (nextDiff) {
          setRewriteDiff(nextDiff);
          setDiffViewMode('changes');
        }
        if (trimmedRevision) {
          setRevisionInstruction('');
        }
        if (targetSubIds.length > 0) {
          setSelectedTargetSubNodeIds([]);
        }
        if (!lastStreamWarningRef.current) {
          setChapterSaveMsg({
            type: 'success',
            text:
              targetSubIds.length > 0
                ? trimmedRevision
                  ? `已按要求重新生成选中的 ${targetSubIds.length} 个小节并自动保存（同章其余小节原样保留）`
                  : `已定向生成选中的 ${targetSubIds.length} 个小节并自动保存（同章其余小节原样保留）`
                : trimmedRevision
                  ? '已按要求重新生成本章正文并自动保存，可在下方对比原稿或一键回退'
                  : hasExisting
                    ? '已重新生成本章正文并自动保存，可在下方对比原稿或一键回退'
                    : '本章正文已生成完成并自动保存',
          });
          setTimeout(() => {
            if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
              setChapterSaveMsg(null);
            }
          }, 4000);
        }
      }
    }
  };

  // 显式点击「停止生成」才调用后端取消单章生成任务（切章/切页绝不调用）
  const handleStopChapterStream = async (chapterId?: string) => {
    const projectId = selectedProjectIdRef.current;
    const targetChapterId = chapterId || selectedChapterIdRef.current;
    if (!projectId || !targetChapterId) return;
    const reqSeq = projectSeqRef.current;
    const localDraft =
      selectedChapterIdRef.current === targetChapterId ? streamContentRef.current : '';

    if (activeSseChapterIdRef.current === targetChapterId) {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      activeSseChapterIdRef.current = null;
      setActiveSseChapterId(null);
    }

    let tid = activeChapterTasksRef.current[targetChapterId];
    if (!tid || tid === '__pending__') {
      try {
        const res = await tasksApi.list({ project_id: projectId, task_types: ['chapter_gen'] });
        const matched = (res.data?.active_tasks || []).find(
          (t) => String(t.meta?.chapter_id || '') === targetChapterId,
        );
        if (matched?.task_id) {
          tid = matched.task_id;
        }
      } catch {
        // 忽略探测异常
      }
    }

    if (tid && tid !== '__pending__') {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }

    if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
    syncActiveChapterTasks((prev) => {
      if (!(targetChapterId in prev)) return prev;
      const next = { ...prev };
      delete next[targetChapterId];
      return next;
    });
    await loadChapters(projectId);
    if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;

    if (selectedChapterIdRef.current === targetChapterId) {
      const syncStoppedChapter = async (allowEmptyOverwrite: boolean) => {
        try {
          const detailRes = await generateApi.getChapterContent(projectId, targetChapterId);
          if (
            reqSeq !== projectSeqRef.current ||
            selectedProjectIdRef.current !== projectId ||
            selectedChapterIdRef.current !== targetChapterId ||
            activeSseChapterIdRef.current === targetChapterId
          ) {
            return false;
          }
          const ch = detailRes.data?.chapter;
          const dbText = ch?.content || '';
          const shouldPreserveLocal =
            !allowEmptyOverwrite && !dbText.trim() && localDraft.trim().length > 0;
          if (!shouldPreserveLocal) {
            setStreamContent(dbText);
            setContentDirty(false);
          } else {
            // 后端异步保存半途草稿（>200字）可能尚未提交，先保留本地已收草稿不刷空
            setStreamContent(localDraft);
          }
          setChapterSupplement(ch?.supplement || '');
          setChapterHints(ch?.chapter_hints || null);
          const illUrl = String(
            (ch as (typeof ch & { illustration_data_url?: string | null }) | undefined)
              ?.illustration_data_url || '',
          );
          setChapterHasIllustration(Boolean(ch?.has_illustration || illUrl));
          setChapterIllustrationUrl(illUrl);
          setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
          setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
          return Boolean(dbText.trim());
        } catch {
          return false;
        }
      };

      const hasDbContent = await syncStoppedChapter(false);
      if (!hasDbContent && localDraft.trim().length > 200) {
        // 短暂延迟复查一次，待后台 _save_partial_bg 提交后同步最新状态（仍不刷空）
        setTimeout(() => {
          if (
            reqSeq !== projectSeqRef.current ||
            selectedProjectIdRef.current !== projectId
          ) {
            return;
          }
          void loadChapters(projectId);
          if (selectedChapterIdRef.current === targetChapterId) {
            void syncStoppedChapter(false);
          }
        }, 450);
      }
    }
  };

  // 显式点击「停止批量生成」才调用后端取消批量任务（切页绝不调用）
  const handleStopBatch = async () => {
    const projectId = selectedProjectIdRef.current;
    if (!projectId || batchStopping) return;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;

    setBatchStopping(true);
    setError('');
    try {
      let tid = batchTaskIdRef.current || batchTaskId;
      if (!tid) {
        try {
          const res = await tasksApi.list({
            project_id: projectId,
            task_types: ['batch_chapter_gen'],
          });
          tid = (res.data?.active_tasks || [])[0]?.task_id || null;
        } catch (e: unknown) {
          if (isStale()) return;
          setError(getApiErrorMessage(e, '停止批量生成失败，请重试'));
          return;
        }
      }

      if (tid) {
        try {
          await tasksApi.cancel(tid);
        } catch (e: unknown) {
          // 取消失败时后台可能仍在生成：保留运行状态与轮询，由轮询感知真实终态
          if (isStale()) return;
          setError(getApiErrorMessage(e, '停止批量生成失败，后台可能仍在生成，请重试'));
          return;
        }
        useTaskStore.getState().markTaskConsumed(tid);
      }

      if (isStale()) return;
      batchPollTokenRef.current += 1;
      batchTaskIdRef.current = null;
      setBatchTaskId(null);
      setBatchRunning(false);
      setBatchCurrentChapterId(null);
      setBatchActiveChapters([]);
      setBatchProgress(null);
      setChapterSaveMsg({ type: 'success', text: '已停止批量生成，已完成章节已保留' });
      setTimeout(() => {
        if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
      }, 4000);
      await loadChapters(projectId);
      if (selectedChapterIdRef.current) {
        void refreshSelectedChapterContent(projectId, selectedChapterIdRef.current, reqSeq);
      }
    } finally {
      if (!isStale()) setBatchStopping(false);
    }
  };

  // 真正的后台受控并发异步批量生成章节：立即返回 task_id，多章并发生成逐章落库，期间可自由切换查看已完成章节或离开当前页面
  const handleBatchGenerate = async (force: boolean = false) => {
    if (
      !selectedProjectId ||
      batchRunning ||
      Object.keys(activeChapterTasksRef.current).length > 0
    ) {
      return;
    }
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;

    const pending = force ? chapters : chapters.filter((c) => !isChapterCompleted(c.status));
    if (pending.length === 0) {
      setError('没有待生成的章节（已生成章节不会重跑；如需重新生成请单独点击该章节操作）');
      return;
    }

    // 若当前章节有未保存的补充说明，先自动落库以免批量生成时遗漏
    if (supplementDirty && selectedChapterId) {
      const saveChapterId = selectedChapterId;
      try {
        await generateApi.saveChapterContent(projectId, saveChapterId, {
          supplement: chapterSupplement,
        });
        if (isProjectStale()) return;
        if (selectedChapterIdRef.current === saveChapterId) {
          setSupplementDirty(false);
        }
      } catch {
        if (isProjectStale()) return;
        // 忽略自动保存错误，不阻断批量任务
      }
    }

    if (isProjectStale()) return;

    setError('');
    try {
      const configuredConcurrency = usePreferencesStore.getState().batchChapterConcurrency;
      const batchPayload = {
        force,
        mode: genMode,
        concurrency: configuredConcurrency,
        enable_illustration: enableIllustration,
        ...(enableIllustration
          ? {
              illustration_provider: aiImageProvider || 'default',
              illustration_size: aiImageSize,
              remove_watermark: removeWatermark,
            }
          : {}),
      };
      const res = await generateApi.batchGenerateChapters(projectId, batchPayload);
      if (isProjectStale()) return;
      const taskId = res.data?.task_id;
      if (!taskId) {
        setError('启动批量生成任务失败：未返回任务 ID');
        return;
      }
      const totalChapters = res.data?.total_chapters || pending.length;
      const effConcurrency = res.data?.concurrency || configuredConcurrency;
      const initialActiveList: BatchActiveChapterItem[] = pending
        .slice(0, Math.min(effConcurrency, pending.length))
        .map((c) => ({
          chapter_id: c.id,
          title: c.title,
          chars: 0,
          phase: 'content',
        }));
      void pollBatchTask(projectId, taskId, reqSeq, {
        task_id: taskId,
        task_type: 'batch_chapter_gen',
        status: (res.data?.status as BackgroundTaskResponse['status']) || 'pending',
        progress: 0,
        progress_message: `正在批量生成章节正文（已完成 0/${totalChapters} 章）...`,
        meta: {
          total_chapters: totalChapters,
          completed_count: 0,
          completed_chapter_ids: [],
          completed_illustration_chapter_ids: [],
          concurrency: effConcurrency,
          active_chapters: initialActiveList,
          active_chapter_ids: initialActiveList.map((c) => c.chapter_id),
          current_chapter_id: pending[0]?.id || null,
          current_chapter_title: pending[0]?.title || '',
        },
      });
    } catch (e: unknown) {
      if (isProjectStale()) return;
      setError(getApiErrorMessage(e, '启动批量章节生成失败'));
    }
  };

  const handleAppendRevisionChip = (chip: string) => {
    const setter = selectedSubsectionId ? setSubsectionRevisionInstruction : setRevisionInstruction;
    setter((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return chip;
      if (trimmed.includes(chip)) return trimmed;
      return `${trimmed}；${chip}`;
    });
  };

  const handleAppendOutlineFeedbackChip = (chip: string) => {
    setOutlineFeedback((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return chip;
      if (trimmed.includes(chip)) return trimmed;
      return `${trimmed}；${chip}`;
    });
  };

  const handleCopyContent = async () => {
    const textToCopy = selectedSubsectionId ? subsectionContent : streamContent;
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setContentCopied(true);
      setTimeout(() => setContentCopied(false), 2000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = textToCopy;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setContentCopied(true);
      setTimeout(() => setContentCopied(false), 2000);
    }
  };

  // 页面内跳往其他页面的入口：正文、小节、补充素材或目录有未保存修改时先确认，避免本地修改静默丢失
  const navigateWithUnsavedGuard = (to: string) => {
    const dirtyParts: string[] = [];
    if ((contentDirty || subsectionDirty) && !isCurrentChapterStreaming) dirtyParts.push('章节正文');
    if (supplementDirty) dirtyParts.push('补充素材');
    if (outlineDirty || editingNode) dirtyParts.push('目录');
    if (dirtyParts.length > 0) {
      openConfirmDialog(
        { type: 'leave_page', to },
        `${dirtyParts.join('、')}有未保存的修改，离开本页后这些修改将丢失。\n\n确定要放弃修改并离开吗？`,
      );
      return;
    }
    navigate(to);
  };

  const requestSectionChange = (target: 'outline' | 'generate') => {
    if (target === activeSection) return;
    if (target === 'generate' && !chaptersLoading && chapters.length === 0) return;
    if (activeSection === 'outline' && target === 'generate' && (outlineDirty || Boolean(editingNode))) {
      setPendingConfirmAction({ type: 'switch_section', targetSection: target });
      setOverwriteMsg(
        '当前目录存在尚未保存的修改，直接进入「② 撰写章节正文」不会同步这些修改（仍将使用上次保存的章节列表）。\n\n确定要直接切换吗？',
      );
      setShowOverwriteConfirm(true);
      return;
    }
    setActiveSection(target);
  };

  const requestChapterChange = (chapterId: string) => {
    if (isMobile && mobileChapterDrawerOpen) {
      setMobileChapterDrawerOpen(false);
    }
    if (!chapterId) return;
    if (chapterId === selectedChapterId && !selectedSubsectionId) return;
    if (!isCurrentChapterStreaming && (contentDirty || supplementDirty || subsectionDirty)) {
      const dirtyParts: string[] = [];
      if (subsectionDirty) dirtyParts.push('当前小节正文');
      else if (contentDirty) dirtyParts.push('章节正文');
      if (supplementDirty) dirtyParts.push('章节补充说明');
      if (chapterId === selectedChapterId) {
        setPendingConfirmAction({ type: 'switch_subsection', chapterId, subNodeId: null });
      } else {
        setPendingConfirmAction({ type: 'switch_chapter', chapterId });
      }
      setOverwriteMsg(
        `当前${dirtyParts.join('与')}存在未保存修改，切换后这些修改将被丢弃。\n\n确定要放弃未保存修改并切换吗？`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    setPendingHighlight(null);
    pendingEditorSelectionRef.current = null;
    pendingJumpIntentRef.current = null;
    pendingSubsectionIdRef.current = null;
    pendingTargetSubNodeIdsRef.current = null;
    setSelectedSubsectionId(null);
    setSubsectionContent('');
    setSubsectionDirty(false);
    setSubsectionRevisionInstruction('');
    if (chapterId !== selectedChapterId) {
      setSelectedChapterId(chapterId);
    }
  };

  // 左侧树跨章勾选或批量选中未写小节：自动切换到目标大章并保持统一整章工作台（不进入单小节独立视图）
  const switchChapterWithTargetSubNodes = (chapterId: string, nextTargetIds: string[]) => {
    if (!chapterId) return;
    const deduped = Array.from(new Set(nextTargetIds.map((id) => id.trim()).filter(Boolean)));
    if (chapterId === selectedChapterId) {
      setSelectedTargetSubNodeIds(deduped);
      return;
    }
    if (!isCurrentChapterStreaming && (contentDirty || supplementDirty || subsectionDirty)) {
      const dirtyParts: string[] = [];
      if (subsectionDirty) dirtyParts.push('当前小节正文');
      else if (contentDirty) dirtyParts.push('章节正文');
      if (supplementDirty) dirtyParts.push('章节补充说明');
      setPendingConfirmAction({
        type: 'switch_chapter',
        chapterId,
        targetSubNodeIds: deduped,
      });
      setOverwriteMsg(
        `当前${dirtyParts.join('与')}存在未保存修改，切换后这些修改将被丢弃。\n\n确定要放弃未保存修改并切换吗？`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    setPendingHighlight(null);
    pendingEditorSelectionRef.current = null;
    pendingJumpIntentRef.current = null;
    pendingSubsectionIdRef.current = null;
    pendingTargetSubNodeIdsRef.current = deduped.length > 0 ? { chapterId, ids: deduped } : null;
    setSelectedSubsectionId(null);
    setSubsectionContent('');
    setSubsectionDirty(false);
    setSubsectionRevisionInstruction('');
    setSelectedTargetSubNodeIds(deduped);
    setSelectedChapterId(chapterId);
  };

  // 左侧章节目录树：点击二级/三级分组或二/三/四级叶子节点勾选框时，联动全选或取消其下全部叶子小节 ID
  const toggleGroupLeafSelection = (chapterId: string, leafIds: string[]) => {
    const deduped = Array.from(new Set(leafIds.map((id) => id.trim()).filter(Boolean)));
    if (!chapterId || deduped.length === 0) return;
    if (chapterId !== selectedChapterId) {
      switchChapterWithTargetSubNodes(chapterId, deduped);
      return;
    }
    setSelectedTargetSubNodeIds((prev) => {
      const prevSet = new Set(prev);
      const allSelected = deduped.every((id) => prevSet.has(id));
      if (allSelected) {
        const dropSet = new Set(deduped);
        return prev.filter((id) => !dropSet.has(id));
      }
      const next = [...prev];
      for (const id of deduped) {
        if (!prevSet.has(id)) next.push(id);
      }
      return next;
    });
  };

  const applySubsectionSelection = (chapterId: string, subNodeId: string | null) => {
    if (isMobile && mobileChapterDrawerOpen) {
      setMobileChapterDrawerOpen(false);
    }
    setSubsectionDirty(false);
    setContentDirty(false);
    setSubsectionRevisionInstruction('');
    if (chapterId !== selectedChapterId) {
      pendingSubsectionIdRef.current = subNodeId;
      setSelectedSubsectionId(null);
      setSubsectionContent('');
      setPendingHighlight(null);
      pendingEditorSelectionRef.current = null;
      if (subNodeId) {
        setExpandedSidebarChapterIds((prev) => ({ ...prev, [chapterId]: true }));
      }
      setSelectedChapterId(chapterId);
      return;
    }
    if (!subNodeId) {
      pendingSubsectionIdRef.current = null;
      setSelectedSubsectionId(null);
      setSubsectionContent('');
      return;
    }
    setExpandedSidebarChapterIds((prev) => ({ ...prev, [chapterId]: true }));
    const matched = chapterSubsections.find((s) => s.sub_node_id === subNodeId);
    if (matched) {
      setSelectedSubsectionId(matched.sub_node_id);
      setSubsectionContent(matched.content || '');
    } else if (selectedProjectId) {
      pendingSubsectionIdRef.current = subNodeId;
      void loadChapterSubsections(selectedProjectId, chapterId, projectSeqRef.current, chapterLoadSeqRef.current, {
        focusSubId: subNodeId,
      });
    }
  };

  const requestSubsectionSelect = (chapterId: string, subNodeId: string | null) => {
    if (chapterId === selectedChapterId && subNodeId === selectedSubsectionId) {
      if (isMobile && mobileChapterDrawerOpen) setMobileChapterDrawerOpen(false);
      return;
    }
    if (!isCurrentChapterStreaming && (subsectionDirty || contentDirty || supplementDirty)) {
      const dirtyParts: string[] = [];
      if (subsectionDirty) dirtyParts.push('当前小节正文');
      else if (contentDirty) dirtyParts.push('章节正文');
      if (supplementDirty) dirtyParts.push('章节补充说明');
      openConfirmDialog(
        { type: 'switch_subsection', chapterId, subNodeId },
        `当前${dirtyParts.join('与')}存在未保存修改，切换后这些修改将被丢弃。\n\n确定要放弃修改并切换吗？`,
      );
      return;
    }
    applySubsectionSelection(chapterId, subNodeId);
  };

  const handleSaveSubsection = async () => {
    if (!selectedProjectId || !selectedChapterId || !selectedSubsectionId || subsectionSaving) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSubId = selectedSubsectionId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const activeSub = chapterSubsections.find((s) => s.sub_node_id === reqSubId);
    const subTitle = activeSub?.title || '本小节';
    const isChapterStale = () =>
      reqSeq !== projectSeqRef.current ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedProjectIdRef.current !== projectId ||
      selectedChapterIdRef.current !== reqChapterId;
    const isStale = () =>
      isChapterStale() || selectedSubsectionIdRef.current !== reqSubId;

    setSubsectionSaving(true);
    setError('');
    try {
      const res = await api.put<{
        success?: boolean;
        chapter?: ChapterInfo & { content?: string; versions?: ChapterVersionItem[]; revision_history?: RevisionHistoryItem[] };
        subsection?: ParsedSubsectionItem | null;
        subsections?: ParsedSubsectionItem[];
      }>(`/generate/${projectId}/content/${reqChapterId}/subsection/${encodeURIComponent(reqSubId)}`, {
        content: subsectionContent,
      });
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      if (!isChapterStale()) {
        const savedCh = res.data?.chapter;
        if (savedCh) {
          if (!contentDirtyRef.current || selectedSubsectionIdRef.current !== null) {
            setStreamContent(savedCh.content || '');
          }
          if (Array.isArray(savedCh.versions)) setChapterVersions(savedCh.versions);
          if (Array.isArray(savedCh.revision_history)) setRevisionHistory(savedCh.revision_history);
        }
        if (Array.isArray(res.data?.subsections)) {
          setChapterSubsections(res.data.subsections);
        }
        if (
          !isStale() &&
          shouldApplySubsectionGenToEditor(
            reqChapterId,
            reqSubId,
            selectedChapterIdRef.current,
            selectedSubsectionIdRef.current,
          )
        ) {
          if (res.data?.subsection) {
            setSubsectionContent(res.data.subsection.content || '');
          }
          setSubsectionDirty(false);
          setContentDirty(false);
          setChapterSaveMsg({
            type: 'success',
            text: `小节《${subTitle}》已保存（同章其余小节原样保留，已自动备份历史版本）`,
          });
          setTimeout(() => {
            if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
              setChapterSaveMsg(null);
            }
          }, 4000);
        }
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (!isChapterStale()) {
        setChapterSaveMsg({ type: 'error', text: getApiErrorMessage(e, `保存小节《${subTitle}》失败`) });
      }
    } finally {
      if (!isChapterStale()) setSubsectionSaving(false);
    }
  };

  const handleGenerateSubsection = async (options?: { revisionInstruction?: string }) => {
    if (
      !selectedProjectId ||
      !selectedChapterId ||
      !selectedSubsectionId ||
      subsectionGenerating ||
      isCurrentChapterStreaming ||
      batchRunning
    ) {
      return;
    }
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSubId = selectedSubsectionId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const activeSub = chapterSubsections.find((s) => s.sub_node_id === reqSubId);
    const subTitle = activeSub?.title || '本小节';
    const preSubContent = subsectionContent;
    const revText = (options?.revisionInstruction ?? subsectionRevisionInstruction).trim();
    const isChapterStale = () =>
      reqSeq !== projectSeqRef.current ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      selectedProjectIdRef.current !== projectId ||
      selectedChapterIdRef.current !== reqChapterId;
    const isStale = () =>
      isChapterStale() || selectedSubsectionIdRef.current !== reqSubId;

    setSubsectionGenerating(true);
    setError('');
    setChapterSaveMsg(null);
    try {
      const res = await api.post<{
        success?: boolean;
        content?: string;
        word_count?: number;
        chapter?: ChapterInfo & { content?: string; versions?: ChapterVersionItem[]; revision_history?: RevisionHistoryItem[] };
        subsection?: ParsedSubsectionItem | null;
        subsections?: ParsedSubsectionItem[];
      }>(
        `/generate/${projectId}/content/${reqChapterId}/subsection/${encodeURIComponent(reqSubId)}/generate`,
        {
          mode: genModeRef.current,
          supplement: chapterSupplement,
          revision_instruction: revText,
          current_subsection_content:
            subsectionDirty || (Boolean(revText) && Boolean(subsectionContent.trim()))
              ? subsectionContent
              : undefined,
          apply_revision_history: applyRevisionHistory,
          async_mode: false,
        },
        { timeout: 300000 },
      );
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      if (!isChapterStale()) {
        const savedCh = res.data?.chapter;
        if (savedCh) {
          if (!contentDirtyRef.current || selectedSubsectionIdRef.current !== null) {
            setStreamContent(savedCh.content || '');
          }
          if (Array.isArray(savedCh.versions)) setChapterVersions(savedCh.versions);
          if (Array.isArray(savedCh.revision_history)) setRevisionHistory(savedCh.revision_history);
        }
        if (Array.isArray(res.data?.subsections)) {
          setChapterSubsections(res.data.subsections);
        }
        if (
          !isStale() &&
          shouldApplySubsectionGenToEditor(
            reqChapterId,
            reqSubId,
            selectedChapterIdRef.current,
            selectedSubsectionIdRef.current,
          )
        ) {
          const nextSubContent = res.data?.subsection
            ? res.data.subsection.content || ''
            : typeof res.data?.content === 'string'
              ? res.data.content
              : '';
          if (res.data?.subsection || typeof res.data?.content === 'string') {
            setSubsectionContent(nextSubContent);
          }
          if (
            preSubContent.trim() &&
            nextSubContent.trim() &&
            preSubContent.trim() !== nextSubContent.trim()
          ) {
            const subDiff: ChapterRewriteDiff = {
              chapterId: reqChapterId,
              original: preSubContent,
              revised: nextSubContent,
              backupVersionId: savedCh?.versions?.[0]?.id || null,
              scope: 'single_subsection',
              subNodeId: reqSubId,
              label: `小节《${subTitle}》重新生成对比`,
              instruction: revText || undefined,
            };
            completedRewriteDiffByChapterRef.current[reqChapterId] = subDiff;
            setRewriteDiff(subDiff);
            setDiffViewMode('changes');
          }
          setSubsectionDirty(false);
          setContentDirty(false);
          if (revText) setSubsectionRevisionInstruction('');
          setChapterSaveMsg({
            type: 'success',
            text: preSubContent.trim()
              ? `已重新生成小节《${subTitle}》（同章其他小节原样保留，可在下方对比原稿或一键回退）`
              : `已单独生成小节《${subTitle}》（同章其他小节原样保留）`,
          });
        } else {
          // 用户已切换到同章其他小节或整章视图：仅后台刷新 chapterSubsections 与整章正文，绝不覆盖正在看的小节编辑器
          setChapterSaveMsg({
            type: 'success',
            text: `后台小节《${subTitle}》已完成并无损合入本章正文（未覆盖当前编辑区）`,
          });
        }
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 5000);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (!isChapterStale()) {
        setError(getApiErrorMessage(e, revText ? `重写小节《${subTitle}》失败` : `生成小节《${subTitle}》失败`));
      }
    } finally {
      if (!isChapterStale()) setSubsectionGenerating(false);
    }
  };

  const handleRestoreOutlineVersion = async (versionId: string, skipDirtyCheck: boolean = false) => {
    if (!selectedProjectId || restoringOutlineVersionId || loading) return;
    if (!skipDirtyCheck && (outlineDirty || Boolean(editingNode))) {
      openConfirmDialog(
        { type: 'restore_outline_version', versionId },
        '当前目录存在未保存修改，回退将放弃这些未保存修改，并把当前已保存目录备份至历史版本。\n\n确定要回退到此历史版本吗？',
      );
      return;
    }
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;

    setRestoringOutlineVersionId(versionId);
    setError('');
    try {
      const res = await api.post<{
        success?: boolean;
        outline?: Record<string, unknown>;
        mode?: string;
        versions?: OutlineVersionItem[];
        chapters_synced?: number;
      }>(`/generate/${projectId}/outline/versions/${encodeURIComponent(versionId)}/restore`);
      if (isStale()) return;
      if (res.data?.outline) {
        processOutlineResult(
          projectId,
          { outline: res.data.outline, mode: res.data.mode || outlineModeRef.current },
          reqSeq,
          { resetCoverage: true },
        );
      } else {
        coverageSeqRef.current += 1;
        coveragePollTokenRef.current += 1;
        coverageTaskIdRef.current = null;
        setCoverageTaskId(null);
        setCoverageProgress(null);
        setScoreCoverage(null);
        setCoverageStatus('idle');
        setOutlineCoverageStale(false);
      }
      if (Array.isArray(res.data?.versions)) {
        setOutlineVersions(res.data.versions);
      } else {
        void loadOutlineVersions(projectId);
      }
      setOutlineDirty(false);
      outlineDirtyRef.current = false;
      setEditingNode(null);
      setEditText('');
      setPreviewOutlineVersionId(null);
      setHasSavedOutline(true);
      await refreshChapterNodeIdMap(projectId, reqSeq);
      if (isStale()) return;
      void loadPipelineGates(projectId);
      setOutlineSaveMsg({
        type: 'success',
        text: `已一键回退至历史大纲版本（当前版已自动备份至历史记录，共 ${res.data?.chapters_synced ?? ''} 章已同步）`,
      });
      setTimeout(() => {
        if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
      }, 5000);
    } catch (e: unknown) {
      if (!isStale()) {
        setError(getApiErrorMessage(e, '回退大纲历史版本失败'));
      }
    } finally {
      if (!isStale()) setRestoringOutlineVersionId(null);
    }
  };

  const getGateReadinessError = useCallback(
    (stage: string): string | null => {
      if (stage === 'interpret_review') {
        const hasInterpret = currentProjectWorkflow
          ? Boolean(currentProjectWorkflow.interpret_completed)
          : outlineNodes.length > 0 || chapters.length > 0;
        if (!hasInterpret) {
          return '当前项目尚未完成有效的招标解读，请先在「招标解读」完成解读后再进行阶段确认';
        }
      } else if (stage === 'outline_review') {
        if (outlineNodes.length === 0) {
          return '当前项目暂无目录章节，请先在「① 编排标书目录」生成或保存目录后再进行阶段确认';
        }
      } else if (stage === 'content_review') {
        if (completedChaptersCount === 0) {
          return '当前项目尚无已生成正文的章节，请先在「② 撰写章节正文」生成正文后再进行阶段确认';
        }
      } else if (stage === 'check_review' || stage === 'format_review' || stage === 'final_review') {
        if (completedChaptersCount === 0) {
          return '当前项目尚无已生成正文的章节，请先完成章节正文生成后再进行阶段确认';
        }
      }
      return null;
    },
    [currentProjectWorkflow, outlineNodes.length, chapters.length, completedChaptersCount],
  );

  const countOutlineNodes = (nodes: OutlineNode[]): number =>
    nodes.reduce((acc, n) => acc + 1 + countOutlineNodes(n.children || []), 0);

  const handleGenerateAiImage = async (
    promptOverride?: string,
    options?: { refinementInstruction?: string; previousPrompt?: string },
  ) => {
    const reqChapterId = selectedChapterId;
    const chapterKey = reqChapterId || '__project__';
    const overrideText = (promptOverride || '').trim();
    const refinementText = (options?.refinementInstruction || '').trim();
    const previousPromptText = (options?.previousPrompt || '').trim();
    if (overrideText) {
      setAiImagePromptsByChapter((prev) => ({ ...prev, [chapterKey]: overrideText }));
    }
    const rawPrompt = overrideText || (aiImagePromptsByChapterRef.current[chapterKey] || '').trim();
    const promptText =
      rawPrompt ||
      previousPromptText ||
      (selectedChapter?.title
        ? `Professional technical diagram for bidding section: ${selectedChapter.title}`
        : '');
    if (!promptText && !refinementText) return;
    if (
      aiImageTasksByChapterRef.current[chapterKey] ||
      aiImageSyncPendingByChapterRef.current[chapterKey]
    ) {
      return;
    }
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;

    setChapterAiImageSyncPending(chapterKey, true);
    setAiImageResultByChapter((prev) => {
      if (!(chapterKey in prev)) return prev;
      const next = { ...prev };
      delete next[chapterKey];
      return next;
    });
    setError('');
    try {
      const payload: Record<string, unknown> = {
        prompt: promptText,
        provider: aiImageProvider || 'default',
        provider_id: aiImageProvider || '',
        image_size: aiImageSize,
        remove_watermark: removeWatermark,
        ...(projectId ? { project_id: projectId } : {}),
        ...(reqChapterId ? { chapter_id: reqChapterId } : {}),
      };
      if (refinementText) {
        payload.refinement_instruction = refinementText;
        payload.previous_prompt = previousPromptText || promptText;
      }
      const res = await api.post<{
        success?: boolean;
        task_id?: string;
        status?: string;
        error?: string;
        saved_illustration?: boolean;
        data?: {
          image_url?: string;
          url?: string;
          base64?: string;
          saved_illustration?: unknown;
          user_prompt?: string;
        };
      }>('/ai-image/generate', payload, {
        timeout: 120000,
        params: { async_mode: true },
      });
      if (isProjectStale()) return;
      if (refinementText) {
        setAiImageRefinementByChapter((prev) => ({ ...prev, [chapterKey]: '' }));
      }
      const displayPrompt = refinementText
        ? `${previousPromptText || promptText}（微调：${refinementText}）`
        : promptText;
      const body = res.data;
      if (body?.task_id) {
        void pollAiImageTask(
          projectId,
          reqChapterId,
          body.task_id,
          reqSeq,
          {
            task_id: body.task_id,
            task_type: 'chapter_image_gen',
            status: (body.status as BackgroundTaskResponse['status']) || 'pending',
            progress: 0.08,
            progress_message: refinementText ? '正在按修改意见微调重绘本章配图...' : '正在生成本章配图...',
            meta: { chapter_id: reqChapterId || '', prompt: displayPrompt.slice(0, 80) },
          },
          displayPrompt,
        );
        return;
      }

      // 兼容同步返回兜底
      if (body?.success === false) {
        throw new Error(body.error || 'AI配图生成失败');
      }
      const inner = body?.data || {};
      const imageUrl =
        inner.image_url ||
        inner.url ||
        (inner.base64
          ? inner.base64.startsWith('data:')
            ? inner.base64
            : `data:image/png;base64,${inner.base64}`
          : '');
      let boundOk = Boolean(body?.saved_illustration || inner.saved_illustration);
      let bindError = '';
      if (!boundOk && imageUrl && projectId && reqChapterId) {
        try {
          await generateApi.saveChapterIllustration(projectId, reqChapterId, {
            image_url: inner.image_url || inner.url,
            base64: inner.base64,
            prompt: inner.user_prompt || displayPrompt,
          } as { image_url?: string; base64?: string });
          boundOk = true;
        } catch (saveErr: unknown) {
          // 落盘失败保留前端预览，但必须明确告知未绑定
          bindError = getApiErrorMessage(saveErr, '保存配图失败');
        }
        if (isProjectStale()) return;
      }
      const bindFailed = Boolean(reqChapterId && imageUrl && !boundOk);
      setAiImageUnsavedUrlByChapter((prev) => {
        if (bindFailed) return { ...prev, [chapterKey]: imageUrl };
        if (!(chapterKey in prev)) return prev;
        const next = { ...prev };
        delete next[chapterKey];
        return next;
      });
      if (bindFailed) {
        setError(`配图已生成但未保存到本章（${bindError}），请在「章节配图」中点击「重新保存」`);
      }
      if (imageUrl) {
        setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: imageUrl }));
        setAiImageHistoryByChapter((prev) => ({
          ...prev,
          [chapterKey]: [
            { prompt: displayPrompt, url: imageUrl, timestamp: Date.now() },
            ...(prev[chapterKey] || []),
          ].slice(0, 5),
        }));
      }
      if (boundOk) {
        if (projectId) {
          void loadChapters(projectId);
          if (reqChapterId) {
            void loadChapterIllustrationVersions(projectId, reqChapterId, reqSeq);
          }
        }
        if (!reqChapterId || selectedChapterIdRef.current === reqChapterId) {
          setChapterHasIllustration(true);
          if (imageUrl) {
            setChapterIllustrationUrl(imageUrl);
          }
        }
      }
      setChapterAiImageSyncPending(chapterKey, false);
    } catch (e: unknown) {
      if (isProjectStale()) return;
      setChapterAiImageSyncPending(chapterKey, false);
      setError(getApiErrorMessage(e, 'AI配图生成失败'));
    }
  };

  // 选用历史配图或重新保存未落盘的配图：仅在保存成功后才更新本章绑定状态
  const handleSelectHistoryImage = async (url: string) => {
    if (!url) return;
    const reqChapterId = selectedChapterId;
    const chapterKey = reqChapterId || '__project__';
    if (aiImageSyncPendingByChapterRef.current[chapterKey]) return;
    if (!selectedProjectId || !reqChapterId) {
      setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: url }));
      return;
    }
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setChapterAiImageSyncPending(chapterKey, true);
    setError('');
    try {
      await generateApi.saveChapterIllustration(
        projectId,
        reqChapterId,
        url.startsWith('data:') ? { base64: url } : { image_url: url },
      );
      if (isProjectStale()) return;
      setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: url }));
      setAiImageUnsavedUrlByChapter((prev) => {
        if (!(chapterKey in prev)) return prev;
        const next = { ...prev };
        delete next[chapterKey];
        return next;
      });
      if (selectedChapterIdRef.current === reqChapterId) {
        setChapterIllustrationUrl(url);
        setChapterHasIllustration(true);
      }
      void loadChapters(projectId);
      void loadChapterIllustrationVersions(projectId, reqChapterId, reqSeq);
    } catch (e: unknown) {
      if (isProjectStale()) return;
      setError(`配图未保存，请重试：${getApiErrorMessage(e, '保存配图失败')}`);
    } finally {
      if (!isProjectStale()) setChapterAiImageSyncPending(chapterKey, false);
    }
  };

  // 一键回退至后端持久保留的本地历史配图版本（不依赖外部可能过期的签名 URL）
  const handleRestoreIllustrationVersion = async (versionId: string) => {
    if (!selectedProjectId || !selectedChapterId || !versionId || illustrationRestoringVersionId || illustrationRemoving) {
      return;
    }
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const chapterKey = reqChapterId;
    const reqSeq = projectSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setIllustrationRestoringVersionId(versionId);
    setError('');
    try {
      const res = await api.post<{
        success?: boolean;
        has_illustration?: boolean;
        illustration_data_url?: string;
        prompt?: string;
        versions?: ChapterIllustrationVersionItem[];
      }>(
        `/generate/${projectId}/content/${reqChapterId}/illustration/versions/${encodeURIComponent(versionId)}/restore`,
      );
      if (isProjectStale()) return;
      const restoredUrl = String(res.data?.illustration_data_url || '');
      if (Array.isArray(res.data?.versions)) {
        setIllustrationVersionsByChapter((prev) => ({ ...prev, [reqChapterId]: res.data.versions || [] }));
      }
      setAiImageUnsavedUrlByChapter((prev) => {
        if (!(chapterKey in prev)) return prev;
        const next = { ...prev };
        delete next[chapterKey];
        return next;
      });
      if (restoredUrl) {
        setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: restoredUrl }));
      }
      if (selectedChapterIdRef.current === reqChapterId) {
        setChapterHasIllustration(true);
        if (restoredUrl) setChapterIllustrationUrl(restoredUrl);
        if (res.data?.prompt) {
          setAiImagePromptsByChapter((prev) => ({ ...prev, [chapterKey]: String(res.data?.prompt || '') }));
        }
        setChapterSaveMsg({ type: 'success', text: '已一键恢复选中的历史配图版本' });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
        }, 4000);
      }
      void loadChapters(projectId);
    } catch (e: unknown) {
      if (!isProjectStale()) {
        setError(getApiErrorMessage(e, '恢复历史配图失败'));
      }
    } finally {
      if (!isProjectStale()) setIllustrationRestoringVersionId(null);
    }
  };

  // 一键移除并解绑当前章节配图（自动保留历史版本可供误删找回）
  const handleRemoveChapterIllustration = async () => {
    if (!selectedProjectId || !selectedChapterId || illustrationRemoving || aiImageLoading) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const chapterKey = reqChapterId;
    const reqSeq = projectSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setIllustrationRemoving(true);
    setError('');
    try {
      const res = await api.delete<{
        success?: boolean;
        removed?: boolean;
        has_illustration?: boolean;
        versions?: ChapterIllustrationVersionItem[];
      }>(`/generate/${projectId}/content/${reqChapterId}/illustration`);
      if (isProjectStale()) return;
      if (Array.isArray(res.data?.versions)) {
        setIllustrationVersionsByChapter((prev) => ({ ...prev, [reqChapterId]: res.data.versions || [] }));
      }
      setAiImageResultByChapter((prev) => {
        if (!(chapterKey in prev)) return prev;
        const next = { ...prev };
        delete next[chapterKey];
        return next;
      });
      setAiImageUnsavedUrlByChapter((prev) => {
        if (!(chapterKey in prev)) return prev;
        const next = { ...prev };
        delete next[chapterKey];
        return next;
      });
      if (selectedChapterIdRef.current === reqChapterId) {
        setChapterHasIllustration(false);
        setChapterIllustrationUrl('');
        setChapterSaveMsg({
          type: 'success',
          text: '已移除本章配图（历史版本仍保留在下方，可随时一键找回）',
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
        }, 4500);
      }
      void loadChapters(projectId);
    } catch (e: unknown) {
      if (!isProjectStale()) {
        setError(getApiErrorMessage(e, '移除本章配图失败'));
      }
    } finally {
      if (!isProjectStale()) setIllustrationRemoving(false);
    }
  };

  const handleInsertIllustrationPlaceholder = () => {
    const activeSub = selectedSubsectionId
      ? chapterSubsections.find((s) => s.sub_node_id === selectedSubsectionId)
      : null;
    const marker = `\n[插图位置：${activeSub?.title || selectedChapter?.title || '核心架构'}示意图]\n`;
    const textarea = manualEditorRef.current;
    const baseText = selectedSubsectionId ? subsectionContent : streamContent;
    const applyText = (val: string) => {
      if (selectedSubsectionId) {
        setSubsectionContent(val);
        setSubsectionDirty(true);
      } else {
        setStreamContent(val);
        setContentDirty(true);
      }
    };
    if (textarea) {
      const start = textarea.selectionStart ?? baseText.length;
      const end = textarea.selectionEnd ?? baseText.length;
      applyText(baseText.slice(0, start) + marker + baseText.slice(end));
      setTimeout(() => {
        textarea.focus();
        const cursorPos = start + marker.length;
        textarea.setSelectionRange(cursorPos, cursorPos);
      }, 0);
    } else {
      applyText(`${baseText}${marker}`);
    }
  };

  const handleInsertPlaceholderSnippet = (snippet: string, blockLine?: boolean) => {
    const textarea = manualEditorRef.current;
    const baseText = selectedSubsectionId ? subsectionContent : streamContent;
    const { nextContent, cursorPos } = insertSnippetAtCursor(
      baseText,
      snippet,
      textarea?.selectionStart,
      textarea?.selectionEnd,
      { blockLine },
    );
    if (selectedSubsectionId) {
      setSubsectionContent(nextContent);
      setSubsectionDirty(true);
    } else {
      setStreamContent(nextContent);
      setContentDirty(true);
    }
    setShowPlaceholderMenu(false);
    if (textarea) {
      setTimeout(() => {
        textarea.focus();
        textarea.setSelectionRange(cursorPos, cursorPos);
      }, 0);
    }
  };

  // C1: 扁平化可见大纲投影列表（支持跨章节/跨层级拖拽 + 精确落点指示）
  const flatVisibleOutlineItems = useMemo(
    () => flattenOutlineTree(outlineNodes, collapsedOutlineIds, draggingOutlineId),
    [outlineNodes, collapsedOutlineIds, draggingOutlineId],
  );
  const allFlatOutlineItems = useMemo(
    () => flattenOutlineTree(outlineNodes),
    [outlineNodes],
  );

  const computeDragIntentFromEvent = (
    event: DragMoveEvent | DragOverEvent | DragEndEvent,
  ): OutlineDropIntent | null => {
    const { active, over, delta } = event;
    if (!over || active.id === over.id) return null;
    const activeId = String(active.id);
    const overId = String(over.id);
    const activeFlatIndex = flatVisibleOutlineItems.findIndex((item) => item.id === activeId);
    const overFlatIndex = flatVisibleOutlineItems.findIndex((item) => item.id === overId);

    let pointerYRatio: number | null = null;
    const translated = active.rect.current.translated;
    const overRect = over.rect;
    if (translated && overRect && overRect.height > 0) {
      const centerY = translated.top + translated.height / 2;
      pointerYRatio = Math.max(0, Math.min(1, (centerY - overRect.top) / overRect.height));
    }

    return resolveDragDropIntent(outlineNodes, activeId, overId, {
      deltaX: delta.x,
      pointerYRatio,
      activeFlatIndex,
      overFlatIndex,
      maxLevel: MAX_OUTLINE_LEVEL,
    });
  };

  const handleOutlineDragStart = (event: DragStartEvent) => {
    setDraggingOutlineId(String(event.active.id));
    setOutlineDropIntent(null);
    outlineDropIntentRef.current = null;
  };

  const handleOutlineDragMove = (event: DragMoveEvent) => {
    const nextIntent = computeDragIntentFromEvent(event);
    const prev = outlineDropIntentRef.current;
    if (
      prev?.targetId !== nextIntent?.targetId ||
      prev?.position !== nextIntent?.position
    ) {
      outlineDropIntentRef.current = nextIntent;
      setOutlineDropIntent(nextIntent);
    }
  };

  const handleOutlineDragOver = (event: DragOverEvent) => {
    const nextIntent = computeDragIntentFromEvent(event);
    const prev = outlineDropIntentRef.current;
    if (
      prev?.targetId !== nextIntent?.targetId ||
      prev?.position !== nextIntent?.position
    ) {
      outlineDropIntentRef.current = nextIntent;
      setOutlineDropIntent(nextIntent);
    }
  };

  const handleOutlineDragCancel = () => {
    setDraggingOutlineId(null);
    setOutlineDropIntent(null);
    outlineDropIntentRef.current = null;
  };

  const handleOutlineDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    const activeId = String(active.id);
    const liveIntent = outlineDropIntentRef.current ?? computeDragIntentFromEvent(event);
    setDraggingOutlineId(null);
    setOutlineDropIntent(null);
    outlineDropIntentRef.current = null;

    if (!over || active.id === over.id) return;
    const baseNodes = flushInlineOutlineEdit();
    let next: OutlineNode[] | null = null;
    if (liveIntent) {
      next = moveOutlineNode(
        baseNodes,
        activeId,
        liveIntent.targetId,
        liveIntent.position,
        MAX_OUTLINE_LEVEL,
      );
      if (next && liveIntent.position === 'inside') {
        setCollapsedOutlineIds((prev) => ({ ...prev, [liveIntent.targetId]: false }));
      }
    }
    if (!next) {
      next = reorderOutlineSiblings(baseNodes, activeId, String(over.id));
    }
    if (next) {
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
    }
  };

  const handlePromoteOutlineNode = (nodeId: string) => {
    const baseNodes = flushInlineOutlineEdit();
    const next = promoteOutlineNode(baseNodes, nodeId, MAX_OUTLINE_LEVEL);
    if (next) {
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
    }
  };

  const handleDemoteOutlineNode = (nodeId: string) => {
    const baseNodes = flushInlineOutlineEdit();
    const next = demoteOutlineNode(baseNodes, nodeId, MAX_OUTLINE_LEVEL);
    if (next) {
      // 确保降级后的新父节点展开可见
      const loc = allFlatOutlineItems.find((i) => i.id === nodeId);
      if (loc && loc.siblingIndex > 0) {
        const parentPeers = loc.parentId
          ? allFlatOutlineItems.filter((i) => i.parentId === loc.parentId)
          : allFlatOutlineItems.filter((i) => i.parentId === null);
        const prevSib = parentPeers[loc.siblingIndex - 1];
        if (prevSib) {
          setCollapsedOutlineIds((prev) => ({ ...prev, [prevSib.id]: false }));
        }
      }
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
    }
  };

  const handleMoveOutlineNodeTo = (
    nodeId: string,
    targetId: string,
    position: OutlineMovePosition,
  ) => {
    const baseNodes = flushInlineOutlineEdit();
    const next = moveOutlineNode(baseNodes, nodeId, targetId, position, MAX_OUTLINE_LEVEL);
    if (next) {
      if (position === 'inside') {
        setCollapsedOutlineIds((prev) => ({ ...prev, [targetId]: false }));
      }
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
      setMoveMenuNodeId(null);
    }
  };

  // 目录拖拽的读屏播报与操作说明（代替 dnd-kit 默认的英文与内部 ID）：用章节标题称呼被拖动的章节
  const outlineDndAccessibility = useMemo(() => {
    const titleById = new Map<string, string>();
    const walk = (nodes: OutlineNode[]) => {
      for (const n of nodes) {
        titleById.set(n.id, n.title || '未命名章节');
        if (n.children && n.children.length > 0) walk(n.children);
      }
    };
    walk(outlineNodes);
    const name = (id: UniqueIdentifier) => `「${titleById.get(String(id)) ?? '章节'}」`;
    const announcements: Announcements = {
      onDragStart: ({ active }) => `已拿起章节${name(active.id)}。`,
      onDragOver: ({ active, over }) =>
        over ? `章节${name(active.id)}移到${name(over.id)}的位置。` : `章节${name(active.id)}不在可放置的位置。`,
      onDragEnd: ({ active, over }) =>
        over ? `章节${name(active.id)}已放到${name(over.id)}的位置。` : `已放下章节${name(active.id)}，位置未变。`,
      onDragCancel: ({ active }) => `已取消拖动，章节${name(active.id)}回到原位。`,
    };
    const screenReaderInstructions: ScreenReaderInstructions = {
      draggable: '按空格键拿起章节，用上下方向键在同级章节间移动，再按空格键放下；按 Esc 取消拖动。',
    };
    return { announcements, screenReaderInstructions };
  }, [outlineNodes]);

  const handleMoveOutlineNode = (nodeId: string, offset: -1 | 1) => {
    const baseNodes = flushInlineOutlineEdit();
    const next = moveOutlineNodeByOffset(baseNodes, nodeId, offset);
    if (next) {
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(Boolean(scoreCoverageRef.current));
    }
  };

  const outlineParentIds = useMemo(() => {
    const ids: string[] = [];
    const walk = (nodes: OutlineNode[]) => {
      for (const n of nodes) {
        if (n.children && n.children.length > 0) {
          ids.push(n.id);
          walk(n.children);
        }
      }
    };
    walk(outlineNodes);
    return ids;
  }, [outlineNodes]);

  const allOutlineCollapsed =
    outlineParentIds.length > 0 && outlineParentIds.every((id) => Boolean(collapsedOutlineIds[id]));

  const handleToggleAllOutlineCollapse = () => {
    if (allOutlineCollapsed) {
      setCollapsedOutlineIds({});
    } else {
      const next: Record<string, boolean> = {};
      for (const id of outlineParentIds) next[id] = true;
      setCollapsedOutlineIds(next);
    }
  };

  const startRenameOutlineNode = (node: OutlineNode) => {
    flushInlineOutlineEdit();
    setEditingNode(node.id);
    setEditText(node.title);
  };

  const addOutlineChildNode = (node: OutlineNode) => {
    const baseNodes = flushInlineOutlineEdit();
    const childId = allocateOutlineNodeId('new', baseNodes);
    const child: OutlineNode = {
      id: childId,
      title: '新子章节',
      level: node.level + 1,
      children: [],
      status: 'pending',
    };
    setCollapsedOutlineIds((prev) => ({ ...prev, [node.id]: false }));
    setOutlineNodes(addChildNode(baseNodes, node.id, child));
    setOutlineDirty(true);
    setEditingNode(childId);
    setEditText('新子章节');
  };

  const deleteOutlineNode = (node: OutlineNode) => {
    const removedIds = collectOutlineNodeIds([node]);
    removedIds.forEach((rid) => {
      usedOutlineNodeIdsRef.current.add(rid);
      syntheticOutlineNodeIdsRef.current.delete(rid);
    });
    if (editingNode && containsOutlineNodeId([node], editingNode)) {
      setEditingNode(null);
      setEditText('');
    }
    const next = removeNode(outlineNodes, node.id);
    setOutlineNodes(next);
    if (next.length === 0) {
      setOutlineResult(null);
      setOutlineBasis(null);
    }
    setOutlineDirty(true);
  };

  const renderOutlineNode = (item: FlatOutlineItem<OutlineNode>) => {
    const { node, depth, level, siblingIndex, siblingCount, hasChildren } = item;
    const isEditing = editingNode === node.id;
    const isCollapsed = Boolean(collapsedOutlineIds[node.id]);
    const canPromote = canPromoteOutlineNode(outlineNodes, node.id);
    const canDemote = canDemoteOutlineNode(outlineNodes, node.id, MAX_OUTLINE_LEVEL);
    const dropIndicator: OutlineMovePosition | null =
      outlineDropIntent && outlineDropIntent.targetId === node.id ? outlineDropIntent.position : null;
    const isMoveMenuOpen = moveMenuNodeId === node.id;

    // 合并节点自带 score_mapping（兼容 string 与 C4 {sp_id, score} 对象）与实时覆盖诊断返回的对应评分项名称
    const coverageMatched = sectionScoreMap.get(node.title.trim().toLowerCase()) || [];
    const nodeScoreLabels = (node.score_mapping || [])
      .map((entry) =>
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object'
            ? `${entry.sp_id}${entry.score !== undefined ? `(${entry.score}分)` : ''}`
            : '',
      )
      .filter(Boolean);
    const mergedScores = Array.from(new Set([...nodeScoreLabels, ...coverageMatched]));

    const moveTargets = isMoveMenuOpen
      ? allFlatOutlineItems.filter(
          (cand) =>
            cand.id !== node.id &&
            (canMoveOutlineNode(outlineNodes, node.id, cand.id, 'before', MAX_OUTLINE_LEVEL) ||
              canMoveOutlineNode(outlineNodes, node.id, cand.id, 'after', MAX_OUTLINE_LEVEL) ||
              canMoveOutlineNode(outlineNodes, node.id, cand.id, 'inside', MAX_OUTLINE_LEVEL)),
        )
      : [];
    const effectiveMoveTarget =
      moveTargetId && moveTargets.some((t) => t.id === moveTargetId)
        ? moveTargetId
        : moveTargets[0]?.id || '';
    const canMoveBefore = Boolean(
      effectiveMoveTarget &&
        canMoveOutlineNode(outlineNodes, node.id, effectiveMoveTarget, 'before', MAX_OUTLINE_LEVEL),
    );
    const canMoveAfter = Boolean(
      effectiveMoveTarget &&
        canMoveOutlineNode(outlineNodes, node.id, effectiveMoveTarget, 'after', MAX_OUTLINE_LEVEL),
    );
    const canMoveInside = Boolean(
      effectiveMoveTarget &&
        canMoveOutlineNode(outlineNodes, node.id, effectiveMoveTarget, 'inside', MAX_OUTLINE_LEVEL),
    );

    return (
      <SortableOutlineItemWrapper
        key={node.id}
        id={node.id}
        disabled={isEditing}
        dropIndicator={dropIndicator}
        indentDepth={depth}
      >
        {({ attributes, listeners, isDragging }) => (
          <div
            className={cn(
              depth > 0 && 'border-l border-l-border/80 pl-1.5',
            )}
          >
            <div
              className={cn(
                'group/outline-row flex min-h-9 items-center gap-1.5 rounded-sm border border-transparent px-2 py-1.5 text-sm transition-colors max-md:flex-wrap md:gap-2 md:px-2.5',
                isEditing ? 'border-primary-border bg-primary-soft' : 'hover:bg-muted/50',
                isDragging && 'border-primary-border bg-primary-soft',
              )}
            >
              <Tooltip content="按住拖动可跨章节重排（向右缩进可作为目标子节）" wrapperClassName="shrink-0">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  {...attributes}
                  {...listeners}
                  disabled={isEditing}
                  aria-label={`拖动排序 ${node.title}`}
                  // 触屏上按住手柄即开始拖动，不触发页面滚动
                  className={cn(
                    'touch-none size-auto p-0.5',
                    isDragging ? 'cursor-grabbing' : 'cursor-grab',
                  )}
                >
                  <GripVertical className="opacity-80" />
                </Button>
              </Tooltip>

              {hasChildren ? (
                <Tooltip content={isCollapsed ? '展开子章节' : '收起子章节'} wrapperClassName="shrink-0">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    aria-label={isCollapsed ? '展开子章节' : '收起子章节'}
                    onClick={() =>
                      setCollapsedOutlineIds((prev) => ({ ...prev, [node.id]: !prev[node.id] }))
                    }
                    className="size-auto p-0.5"
                  >
                    {isCollapsed ? <ChevronRight /> : <ChevronDown />}
                  </Button>
                </Tooltip>
              ) : (
                <span className="w-9 shrink-0 md:w-4.5" />
              )}

              {isEditing ? (
                <div className="flex flex-1 items-center gap-1.5">
                  <Input
                    size="sm"
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') handleSaveEdit(node.id);
                      if (e.key === 'Escape') handleCancelEdit();
                    }}
                    aria-label="章节名称"
                    data-outline-edit-input=""
                    className="flex-1 h-7"
                    autoFocus
                  />
                  <Tooltip content="确认修改">
                    <Button
                      variant="primary"
                      size="icon-sm"
                      type="button"
                      aria-label="确认修改"
                      onClick={() => handleSaveEdit(node.id)}
                      className="size-7"
                    >
                      <Check />
                    </Button>
                  </Tooltip>
                  <Tooltip content="取消">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      aria-label="取消"
                      onClick={handleCancelEdit}
                      className="size-7"
                    >
                      <X />
                    </Button>
                  </Tooltip>
                </div>
              ) : (
                <>
                  <Tooltip content="点击修改章节名称" display="block" wrapperClassName="w-auto min-w-0 flex-1">
                    <span
                      className={cn(
                        'leading-normal cursor-text',
                        depth === 0 ? 'font-semibold' : depth === 1 ? 'font-medium' : 'font-normal',
                        depth === 0 ? 'text-foreground' : 'text-body',
                      )}
                      onClick={() => {
                        flushInlineOutlineEdit();
                        setEditingNode(node.id);
                        setEditText(node.title);
                      }}
                    >
                      {node.title}
                      {hasChildren && (isCollapsed || draggingOutlineId === node.id) && (
                        <span className="ml-1.5 text-2xs font-normal text-muted-foreground">
                          （{draggingOutlineId === node.id ? `含 ${node.children!.length} 节` : `已折叠 ${node.children!.length} 节`}）
                        </span>
                      )}
                    </span>
                  </Tooltip>

                  {dropIndicator === 'inside' && (
                    <Badge variant="primary" className="h-5 shrink-0 text-2xs">
                      放为子节
                    </Badge>
                  )}

                  {(mergedScores.length > 0 || node.page_target || node.is_volume || node.format_locked) && (
                    // 手机端徽章换到标题下方单独一行，操作入口留在标题行末尾
                    <div className="flex min-w-0 max-w-full items-center gap-1.5 max-md:order-last max-md:basis-full max-md:flex-wrap max-md:pl-21 md:contents">
                      {node.is_volume && (
                        <Tooltip content="该顶层目录将作为独立分册，支持在导出页单独拆分为独立 Word 文件">
                          <Badge variant="teal" className="h-5.5 shrink-0 text-2xs">
                            独立分册
                          </Badge>
                        </Tooltip>
                      )}
                      {node.format_locked && (
                        <Tooltip content="已按招标文件给定格式锁定原名称与顺序，生成正文时将严格遵循">
                          <Badge variant="primary" className="h-5.5 shrink-0 text-2xs">
                            格式锁定
                          </Badge>
                        </Tooltip>
                      )}
                      {mergedScores.length > 0 && (
                        <Tooltip content={`关联评分项：${mergedScores.join('、')}`} wrapperClassName="min-w-0 max-w-full md:max-w-60">
                          <Badge variant="success" className="h-5.5 text-2xs">
                            <Target />
                            <span className="truncate">
                              {mergedScores[0]}
                              {mergedScores.length > 1 ? ` 等${mergedScores.length}项` : ''}
                            </span>
                          </Badge>
                        </Tooltip>
                      )}

                      {node.page_target && (
                        <Badge variant="neutral" className="h-5.5 shrink-0 text-2xs tabular-nums">
                          ~{node.page_target}页
                        </Badge>
                      )}
                    </div>
                  )}

                  {isMobile ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label={`章节操作 ${node.title}`}
                          className="shrink-0"
                        >
                          <MoreHorizontal />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="end"
                        onCloseAutoFocus={(event) => {
                          if (!outlineMenuFocusEditRef.current) return;
                          outlineMenuFocusEditRef.current = false;
                          const input = document.querySelector<HTMLInputElement>('[data-outline-edit-input]');
                          if (input) {
                            event.preventDefault();
                            input.focus();
                          }
                        }}
                      >
                        <DropdownMenuItem
                          disabled={siblingIndex === 0}
                          onSelect={() => handleMoveOutlineNode(node.id, -1)}
                        >
                          <ArrowUp />
                          上移
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={siblingIndex >= siblingCount - 1}
                          onSelect={() => handleMoveOutlineNode(node.id, 1)}
                        >
                          <ArrowDown />
                          下移
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!canPromote}
                          onSelect={() => handlePromoteOutlineNode(node.id)}
                        >
                          <CornerUpLeft />
                          升级（提升一级）
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!canDemote}
                          onSelect={() => handleDemoteOutlineNode(node.id)}
                        >
                          <CornerDownRight />
                          降级（归入上一节）
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onSelect={() => {
                            setMoveTargetId('');
                            setMovePosition('after');
                            setMoveMenuNodeId(node.id);
                          }}
                        >
                          <Move />
                          移动到...
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onSelect={() => {
                            outlineMenuFocusEditRef.current = true;
                            startRenameOutlineNode(node);
                          }}
                        >
                          <Edit3 />
                          重命名章节
                        </DropdownMenuItem>
                        {level < MAX_OUTLINE_LEVEL && (
                          <DropdownMenuItem
                            onSelect={() => {
                              outlineMenuFocusEditRef.current = true;
                              addOutlineChildNode(node);
                            }}
                          >
                            <Plus />
                            添加子章节
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="danger" onSelect={() => deleteOutlineNode(node)}>
                          <Trash2 />
                          删除章节
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    // 平时半透明，悬停整行或键盘聚焦到行内时完全显示；触屏设备始终完全显示
                    <div
                      className={cn(
                        'inline-flex shrink-0 items-center gap-0.5 transition-opacity group-hover/outline-row:opacity-100 group-focus-within/outline-row:opacity-100 pointer-coarse:opacity-100',
                        isMoveMenuOpen ? 'opacity-100' : 'opacity-40',
                      )}
                    >
                      <Tooltip content="上移">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="上移"
                          disabled={siblingIndex === 0}
                          onClick={() => handleMoveOutlineNode(node.id, -1)}
                          className="size-6"
                        >
                          <ArrowUp />
                        </Button>
                      </Tooltip>
                      <Tooltip content="下移">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="下移"
                          disabled={siblingIndex >= siblingCount - 1}
                          onClick={() => handleMoveOutlineNode(node.id, 1)}
                          className="size-6"
                        >
                          <ArrowDown />
                        </Button>
                      </Tooltip>
                      <Tooltip content={canPromote ? '升级（提升一级）' : '已是一级章，无法继续升级'}>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="升级"
                          disabled={!canPromote}
                          onClick={() => handlePromoteOutlineNode(node.id)}
                          className="size-6"
                        >
                          <CornerUpLeft />
                        </Button>
                      </Tooltip>
                      <Tooltip content={canDemote ? '降级（成为上一节的子节）' : `无法降级（无前置同级或将超出 ${MAX_OUTLINE_LEVEL} 级）`}>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="降级"
                          disabled={!canDemote}
                          onClick={() => handleDemoteOutlineNode(node.id)}
                          className="size-6"
                        >
                          <CornerDownRight />
                        </Button>
                      </Tooltip>
                      <Popover
                        open={isMoveMenuOpen}
                        onOpenChange={(open) => {
                          if (open) {
                            setMoveTargetId('');
                            setMovePosition('after');
                            setMoveMenuNodeId(node.id);
                          } else if (moveMenuNodeId === node.id) {
                            setMoveMenuNodeId(null);
                          }
                        }}
                      >
                        <PopoverTrigger asChild>
                          <Button
                            variant={isMoveMenuOpen ? 'soft' : 'ghost'}
                            size="icon-sm"
                            type="button"
                            aria-label={`移动章节 ${node.title}`}
                            title="移动到其他章节上方 / 下方 / 子节"
                            className="size-6"
                          >
                            <Move />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent align="end" className="flex w-76 flex-col gap-2.5 p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-foreground">
                              移动「{node.title}」
                            </span>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              type="button"
                              onClick={() => setMoveMenuNodeId(null)}
                              aria-label="关闭移动弹窗"
                              className="size-5.5"
                            >
                              <X />
                            </Button>
                          </div>
                          {moveTargets.length === 0 ? (
                            <div className="text-xs text-muted-foreground">暂无可移动的目标章节</div>
                          ) : (
                            <>
                              <div className="flex flex-col gap-1">
                                <Label className="text-2xs text-muted-foreground">目标章节</Label>
                                <Select
                                  value={effectiveMoveTarget}
                                  onValueChange={(val) => {
                                    setMoveTargetId(val);
                                    if (!canMoveOutlineNode(outlineNodes, node.id, val, movePosition, MAX_OUTLINE_LEVEL)) {
                                      if (canMoveOutlineNode(outlineNodes, node.id, val, 'after', MAX_OUTLINE_LEVEL)) {
                                        setMovePosition('after');
                                      } else if (canMoveOutlineNode(outlineNodes, node.id, val, 'before', MAX_OUTLINE_LEVEL)) {
                                        setMovePosition('before');
                                      } else {
                                        setMovePosition('inside');
                                      }
                                    }
                                  }}
                                >
                                  <SelectTrigger size="sm" aria-label="选择目标章节">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent className="max-h-60">
                                    {moveTargets.map((target) => (
                                      <SelectItem key={target.id} value={target.id}>
                                        {'　'.repeat(target.depth)}
                                        {target.node.title}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div className="flex flex-col gap-1">
                                <Label className="text-2xs text-muted-foreground">放置位置</Label>
                                <div className="grid grid-cols-3 gap-1.5">
                                  <Button
                                    variant={movePosition === 'before' ? 'soft' : 'secondary'}
                                    size="sm"
                                    type="button"
                                    disabled={!canMoveBefore}
                                    onClick={() => setMovePosition('before')}
                                    className="h-7 px-2 text-2xs"
                                  >
                                    上方
                                  </Button>
                                  <Button
                                    variant={movePosition === 'after' ? 'soft' : 'secondary'}
                                    size="sm"
                                    type="button"
                                    disabled={!canMoveAfter}
                                    onClick={() => setMovePosition('after')}
                                    className="h-7 px-2 text-2xs"
                                  >
                                    下方
                                  </Button>
                                  <Button
                                    variant={movePosition === 'inside' ? 'soft' : 'secondary'}
                                    size="sm"
                                    type="button"
                                    disabled={!canMoveInside}
                                    onClick={() => setMovePosition('inside')}
                                    className="h-7 px-2 text-2xs"
                                  >
                                    作为子节
                                  </Button>
                                </div>
                              </div>
                              <div className="flex justify-end gap-1.5 pt-0.5">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={() => setMoveMenuNodeId(null)}
                                  className="h-7 px-2.5 text-xs"
                                >
                                  取消
                                </Button>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  disabled={
                                    !effectiveMoveTarget ||
                                    !canMoveOutlineNode(outlineNodes, node.id, effectiveMoveTarget, movePosition, MAX_OUTLINE_LEVEL)
                                  }
                                  onClick={() =>
                                    handleMoveOutlineNodeTo(node.id, effectiveMoveTarget, movePosition)
                                  }
                                  className="h-7 px-2.5 text-xs"
                                >
                                  <Check /> 确认移动
                                </Button>
                              </div>
                            </>
                          )}
                        </PopoverContent>
                      </Popover>
                      <Tooltip content="重命名章节">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="重命名章节"
                          onClick={() => startRenameOutlineNode(node)}
                          className="size-6.5"
                        >
                          <Edit3 />
                        </Button>
                      </Tooltip>
                      <Tooltip content={level < MAX_OUTLINE_LEVEL ? '添加子章节' : `已达最大层级（${MAX_OUTLINE_LEVEL}级）`}>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="添加子章节"
                          disabled={level >= MAX_OUTLINE_LEVEL}
                          onClick={() => addOutlineChildNode(node)}
                          className="size-6.5"
                        >
                          <Plus />
                        </Button>
                      </Tooltip>
                      <Tooltip content="删除章节">
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label="删除章节"
                          onClick={() => deleteOutlineNode(node)}
                          className="size-6.5 hover:not-disabled:bg-destructive-soft hover:not-disabled:text-destructive"
                        >
                          <Trash2 />
                        </Button>
                      </Tooltip>
                    </div>
                  )}
                </>
              )}
            </div>
            {/* 移动端点击「移动到...」时内联展开移动选择器 */}
            {isMobile && isMoveMenuOpen && moveTargets.length > 0 && (
              <div className="mx-2 mb-1.5 flex flex-col gap-2 rounded-md border bg-muted/50 p-2.5">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                  <span>移动「{node.title}」到：</span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    onClick={() => setMoveMenuNodeId(null)}
                    aria-label="关闭移动"
                    className="size-6"
                  >
                    <X />
                  </Button>
                </div>
                <Select
                  value={effectiveMoveTarget}
                  onValueChange={(val) => setMoveTargetId(val)}
                >
                  <SelectTrigger size="sm" aria-label="选择目标章节">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="max-h-60">
                    {moveTargets.map((target) => (
                      <SelectItem key={target.id} value={target.id}>
                        {'　'.repeat(target.depth)}
                        {target.node.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="flex flex-wrap gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={!canMoveBefore}
                    onClick={() => handleMoveOutlineNodeTo(node.id, effectiveMoveTarget, 'before')}
                    className="h-7 flex-1 text-xs"
                  >
                    移到上方
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={!canMoveAfter}
                    onClick={() => handleMoveOutlineNodeTo(node.id, effectiveMoveTarget, 'after')}
                    className="h-7 flex-1 text-xs"
                  >
                    移到下方
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={!canMoveInside}
                    onClick={() => handleMoveOutlineNodeTo(node.id, effectiveMoveTarget, 'inside')}
                    className="h-7 flex-1 text-xs"
                  >
                    作为子节
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </SortableOutlineItemWrapper>
    );
  };

  const scoringHintsCount = chapterHints?.scoring_points?.length || 0;
  const mandatoryHintsCount = chapterHints?.mandatory_params?.length || 0;
  const hasChapterHints = scoringHintsCount > 0 || mandatoryHintsCount > 0;
  const inferPipelineStartStage = useCallback(
    (
      gatesList: GateInfo[],
      resumeStage: string | null,
      workflow?: ProjectWorkflow | null,
    ): string => {
      if (resumeStage) return resumeStage;
      const gateToNextStage: Array<[string, string]> = [
        ['interpret_review', 'outline'],
        ['outline_review', 'content'],
        ['content_review', 'check'],
        ['check_review', 'format'],
        ['format_review', 'final_check'],
        ['final_review', 'export'],
      ];
      let nextStage = 'interpret';
      let hasConfirmedGate = false;
      for (const [gateName, afterStage] of gateToNextStage) {
        const g = gatesList.find((item) => item.stage === gateName);
        if (g && g.status === 'confirmed') {
          nextStage = afterStage;
          hasConfirmedGate = true;
        } else {
          break;
        }
      }
      if (workflow) {
        if (!hasConfirmedGate && workflow.interpret_completed && !workflow.has_outline) {
          return 'outline';
        }
        if (workflow.has_outline) {
          const allGenerated =
            workflow.total_chapters > 0 &&
            workflow.generated_chapters >= workflow.total_chapters;
          if (!allGenerated && (nextStage === 'interpret' || nextStage === 'outline')) {
            return 'content';
          }
          if (!hasConfirmedGate && allGenerated) {
            return 'check';
          }
        }
      }
      return nextStage;
    },
    [],
  );

  const nextPipelineStartStage = useMemo(
    () =>
      inferPipelineStartStage(
        pipelineGates,
        pipelineResumeStage,
        currentProjectWorkflow,
      ),
    [inferPipelineStartStage, pipelineGates, pipelineResumeStage, currentProjectWorkflow],
  );

  const handleStartPipeline = async (startStage?: string) => {
    if (!selectedProjectId || pipelineRunning) return;
    const reqSeq = projectSeqRef.current;
    const runProjectId = selectedProjectId;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== runProjectId;
    const effectiveStartStage = startStage || nextPipelineStartStage || 'interpret';
    const stageLabel = getPipelineStageLabel(effectiveStartStage);

    setPipelineRunning(true);
    setPipelineMsg(null);
    setPipelineProgress({
      progress: 5,
      message: `正在从「${stageLabel}」开始自动生成...`,
      status: 'running',
    });

    try {
      const startRes = await generateApi.startPipeline(runProjectId, {
        start_stage: effectiveStartStage,
        skip_gates: pipelineSkipGates,
        max_concurrent: usePreferencesStore.getState().pipelineConcurrency,
      });
      if (isStale()) return;
      const taskId = startRes.data?.task_id;
      if (!taskId) {
        setPipelineMsg({ type: 'success', text: '全流程自动生成已完成' });
        setPipelineRunning(false);
        await loadPipelineGates(runProjectId);
        if (isStale()) return;
        await loadOutline(runProjectId);
        if (isStale()) return;
        await loadChapters(runProjectId);
        return;
      }
      await pollPipelineTask(runProjectId, taskId, reqSeq, {
        task_id: taskId,
        task_type: 'multi_agent_pipeline',
        status: (startRes.data?.status as BackgroundTaskResponse['status']) || 'running',
        progress: 0.05,
        progress_message: `正在推进「${stageLabel}」...`,
      });
    } catch (e: unknown) {
      if (!isStale()) {
        setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '启动全流程自动生成失败') });
        setPipelineRunning(false);
      }
    }
  };

  const handleApprovePipelineGate = async (stage: string) => {
    if (!selectedProjectId || pipelineGateBusy) return;
    const readinessError = getGateReadinessError(stage);
    if (readinessError) {
      setPipelineMsg({ type: 'error', text: readinessError });
      return;
    }
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setPipelineMsg(null);
    setPipelineGateBusy(stage);
    try {
      await generateApi.approvePipelineGate(projectId, stage, pipelineGateNotes[stage] || '');
      if (isStale()) return;
      await loadPipelineGates(projectId);
      if (isStale()) return;
      setPipelineMsg({
        type: 'success',
        text: `已确认「${getPipelineGateLabel(stage)}」通过，可点击上方继续按钮推进下一阶段`,
      });
    } catch (e: unknown) {
      if (isStale()) return;
      setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '阶段确认失败') });
    } finally {
      if (!isStale()) setPipelineGateBusy(null);
    }
  };

  const handleResetPipelineGates = async (stage?: string) => {
    if (!selectedProjectId || pipelineGateBusy) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setPipelineMsg(null);
    setPipelineGateBusy(stage || '__all__');
    try {
      const stagesToReset = stage
        ? [stage]
        : pipelineGates
            .filter((g) => g.status === 'confirmed')
            .map((g) => g.stage);
      if (stagesToReset.length === 0) {
        setPipelineMsg({ type: 'info', text: '当前所有阶段确认节点均处于待确认状态，无需重置' });
        return;
      }
      for (const st of stagesToReset) {
        if (isStale()) return;
        await generateApi.resetPipelineGate(projectId, st);
      }
      if (isStale()) return;
      setPipelineResumeStage(null);
      await loadPipelineGates(projectId);
      if (isStale()) return;
      setPipelineMsg({
        type: 'info',
        text: stage
          ? `已将「${getPipelineGateLabel(stage)}」重置为待确认`
          : `已重置 ${stagesToReset.length} 个阶段确认状态`,
      });
    } catch (e: unknown) {
      if (isStale()) return;
      setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '重置阶段确认失败') });
    } finally {
      if (!isStale()) setPipelineGateBusy(null);
    }
  };

  // 「重置审核」会一次清空全部已通过阶段，先确认
  const requestResetAllPipelineGates = () => {
    const confirmedCount = pipelineGates.filter((g) => g.status === 'confirmed').length;
    if (confirmedCount === 0) {
      void handleResetPipelineGates();
      return;
    }
    openConfirmDialog(
      { type: 'reset_review' },
      `将把已通过的 ${confirmedCount} 个阶段全部重置为待审核，之后需逐项重新批准。\n\n确定要重置吗？`,
    );
  };

  const handleCancelExpandTask = async () => {
    const tid = expandTaskId;
    expandPollTokenRef.current += 1;
    setExpandTaskId(null);
    setExpandTaskChapterId(null);
    setExpandLoading(false);
    setExpandProgress(null);
    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }
  };

  const handleRunChapterExpand = async (
    modeOverride?: ChapterExpandMode,
    instructionOverride?: string,
  ) => {
    if (!selectedProjectId || !selectedChapterId || !streamContent.trim() || expandLoading) return;
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const reqExpandSeq = ++expandSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      reqExpandSeq !== expandSeqRef.current ||
      selectedProjectIdRef.current !== projectId ||
      selectedChapterIdRef.current !== reqChapterId;

    const targetMode: ChapterExpandMode = modeOverride || expandMode || 'rewrite';
    const effectiveInstruction = (instructionOverride ?? revisionInstruction).trim();
    setExpandMode(targetMode);
    setExpandLoading(true);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    delete completedExpandByChapterRef.current[reqChapterId];
    setError('');
    try {
      let selectionText = '';
      let selRange: { start: number; end: number } | null = null;
      if (manualEditMode && manualEditorRef.current) {
        const el = manualEditorRef.current;
        if (el.selectionStart !== el.selectionEnd) {
          const rawSel = el.value.slice(el.selectionStart, el.selectionEnd);
          if (rawSel.trim()) {
            selectionText = rawSel;
            selRange = { start: el.selectionStart, end: el.selectionEnd };
          }
        }
      }
      const res = await generateApi.expandChapter(
        projectId,
        reqChapterId,
        {
          mode: targetMode,
          ...(selectionText ? { selection: selectionText } : {}),
          ...(effectiveInstruction ? { instruction: effectiveInstruction } : {}),
        },
        { asyncMode: true },
      );
      if (isStale()) return;

      const taskId = res.data?.task_id;
      if (taskId) {
        void pollExpandTask(
          projectId,
          reqChapterId,
          taskId,
          reqSeq,
          {
            task_id: taskId,
            task_type: 'chapter_expand',
            status: (res.data?.status as BackgroundTaskResponse['status']) || 'pending',
            progress: 0.1,
            progress_message: '已提交 AI 章节精修后台任务，切章/切页仍会继续完成...',
            meta: {
              chapter_id: reqChapterId,
              action: targetMode,
              mode: targetMode,
            },
          },
          selRange,
        );
        return;
      }

      if (res.data?.success === false) {
        setError(res.data.error || 'AI 章节精修失败');
        setExpandLoading(false);
        return;
      }
      const unwrapped: ChapterExpandData | null =
        res.data?.data && typeof res.data.data === 'object'
          ? res.data.data
          : typeof res.data?.revised === 'string'
            ? {
                original: String(res.data.original ?? selectionText ?? streamContent),
                revised: res.data.revised,
                word_count: Number(res.data.word_count ?? res.data.revised.length),
                applied: res.data.applied,
              }
            : null;
      if (!unwrapped || typeof unwrapped.revised !== 'string') {
        setError('AI 精修返回结果为空，请重试');
        setExpandLoading(false);
        return;
      }
      const previewObj = {
        ...unwrapped,
        original: typeof unwrapped.original === 'string' ? unwrapped.original : (selectionText || streamContent),
      };
      completedExpandByChapterRef.current[reqChapterId] = {
        preview: previewObj,
        selectionRange: selRange,
        mode: targetMode,
      };
      setExpandSelectionRange(selRange);
      setExpandPreview(previewObj);
      setDiffViewMode('changes');
      setExpandLoading(false);
    } catch (e: unknown) {
      if (isStale()) return;
      setError(getApiErrorMessage(e, 'AI 章节精修失败'));
      setExpandLoading(false);
    }
  };

  const handleApplyExpandPreview = async (skipDirtyCheck: boolean = false) => {
    if (!selectedProjectId || !selectedChapterId || !expandPreview?.revised) return;
    const useSelectionRange = Boolean(
      expandSelectionRange &&
        expandSelectionRange.start >= 0 &&
        expandSelectionRange.end <= streamContent.length &&
        expandSelectionRange.start < expandSelectionRange.end,
    );
    // 整章精修结果基于上次保存的正文生成，本地有未保存修改时整章替换会覆盖这些修改
    if (
      !skipDirtyCheck &&
      contentDirty &&
      !useSelectionRange &&
      streamContent.trim() !== (expandPreview.original || '').trim()
    ) {
      openConfirmDialog(
        { type: 'apply_refine' },
        '本章正文有未保存的修改，而整章精修结果基于上次保存的正文生成。应用后这些修改将被覆盖，且不会进入历史版本。\n\n如需保留，请取消后先「保存修改」，再重新精修。',
      );
      return;
    }
    const projectId = selectedProjectId;
    const reqChapterId = selectedChapterId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const reqExpandSeq = ++expandSeqRef.current;
    const isProjectStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const isChapterStale = () =>
      isProjectStale() ||
      reqChapterSeq !== chapterLoadSeqRef.current ||
      reqExpandSeq !== expandSeqRef.current ||
      selectedChapterIdRef.current !== reqChapterId;

    setExpandApplying(true);
    setError('');
    try {
      const nextContent =
        useSelectionRange && expandSelectionRange
          ? streamContent.slice(0, expandSelectionRange.start) +
            expandPreview.revised +
            streamContent.slice(expandSelectionRange.end)
          : expandPreview.revised;
      setStreamContent(nextContent);
      const res = await generateApi.saveChapterContent(projectId, reqChapterId, {
        content: nextContent,
        supplement: chapterSupplement,
      });
      if (isProjectStale()) return;
      if (!isChapterStale()) {
        const savedCh = res.data?.chapter;
        if (Array.isArray(savedCh?.versions)) {
          setChapterVersions(savedCh.versions);
        }
        if (Array.isArray(savedCh?.revision_history)) {
          setRevisionHistory(savedCh.revision_history);
        }
        delete completedExpandByChapterRef.current[reqChapterId];
        delete completedRewriteDiffByChapterRef.current[reqChapterId];
        setContentDirty(false);
        setExpandPreview(null);
        setExpandSelectionRange(null);
        setRewriteDiff(null);
        setChapterSaveMsg({
          type: 'success',
          text: `已应用 AI 精修结果并自动保存版本快照（当前 ${nextContent.trim().length} 字）`,
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 4500);
      }
      await loadChapters(projectId);
    } catch (e: unknown) {
      if (isChapterStale()) return;
      setError(getApiErrorMessage(e, '应用精修结果并保存失败'));
    } finally {
      if (!isChapterStale()) {
        setExpandApplying(false);
      }
    }
  };

  const pendingChaptersCount = chapters.filter((c) => !isChapterCompleted(c.status)).length;
  // 桌面端侧栏展开时章节标题与状态已在侧栏显示，标题栏不再重复
  const chapterSidebarVisible = !isMobile && !chapterSidebarCollapsed;
  const confirmDialogCopy = getConfirmDialogCopy(pendingConfirmAction);

  // 错误条渲染在操作所在区域：目录页在目录卡内，撰写页在章节工作台内（无工作台时在页面上方）
  const renderErrorBar = (className?: string) => {
    if (!error) return null;
    return (
      <Alert ref={errorBarRef} role="alert" variant="danger" className={className}>
        <AlertTriangle />
        <AlertDescription>
          {error}
          {isLlmConfigErrorMessage(error) && !canManageLlm
            ? '（请联系管理员在平台设置中检查或配置 AI 模型）'
            : ''}
        </AlertDescription>
        {isLlmConfigErrorMessage(error) && canManageLlm && (
          <AlertAction>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => navigateWithUnsavedGuard('/settings?tab=llm')}
            >
              <Settings />
              <span>前往配置 AI 模型</span>
              <ArrowRight />
            </Button>
          </AlertAction>
        )}
        <AlertClose onClick={() => setError('')} aria-label="关闭错误提示" tooltip="关闭提示" />
      </Alert>
    );
  };

  return (
    <PageContainer>
      <div className="-mb-4">
        <StepHeader
          step={2}
          title="投标生成"
          helpKey="generate"
          subtitle="目录编排、评分覆盖诊断与章节正文生成"
          nextPath="/export"
          nextLabel="下一步：标书导出"
        />
      </div>

      {!selectedProjectId && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>请先在顶部选择或新建投标项目。</AlertDescription>
        </Alert>
      )}

      {/* 统一工作台阶段切换器 + 右侧全流程自动生成入口 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
        {/* 切换阶段可能先弹出“未保存修改”确认，方向键只移动焦点，回车 / 空格才切换 */}
        <Tabs
          value={activeSection}
          onValueChange={(next) => requestSectionChange(next as 'outline' | 'generate')}
          activationMode="manual"
        >
          <TabsList aria-label="投标生成工作阶段">
          <Tooltip
            title="编排标书目录"
            content="生成或拖动调整标书目录，并核对评分项是否漏项。"
          >
            <TabsTrigger value="outline">
              <ListTree />
              <span>① 编排标书目录</span>
              {liveCoverageMetrics !== null && activeSection !== 'outline' && (
                <TabsCount
                  className={cn(
                    liveCoverageMetrics.rateTone === 'success'
                      ? 'bg-success-soft text-success-strong'
                      : liveCoverageMetrics.rateTone === 'warning'
                        ? 'bg-warning-soft text-warning-strong'
                        : 'bg-destructive-soft text-destructive-strong',
                  )}
                >
                  覆盖 {liveCoverageMetrics.coverageRateNum}%
                </TabsCount>
              )}
            </TabsTrigger>
          </Tooltip>

          <Tooltip
            title="撰写章节正文"
            content={
              !chaptersLoading && chapters.length === 0 && activeSection !== 'generate'
                ? '请先保存标书目录后再撰写正文。'
                : '逐章或批量生成、改写、精修正文并配置插图。'
            }
          >
            <TabsTrigger
              value="generate"
              disabled={!chaptersLoading && chapters.length === 0 && activeSection !== 'generate'}
            >
              {chaptersLoading && chapters.length === 0 ? (
                <Spinner aria-hidden="true" />
              ) : chapters.length === 0 && activeSection !== 'generate' ? (
                <Lock />
              ) : (
                <PenTool />
              )}
              <span>② 撰写章节正文</span>
              {chapters.length > 0 && (
                <TabsCount>
                  {completedChaptersCount}/{chapters.length} 章
                </TabsCount>
              )}
            </TabsTrigger>
          </Tooltip>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2">
          <Tooltip
            title="全流程自动生成"
            content="自动连续完成「招标解读 → 生成目录 → 批量写正文 → 合规自检」，可选每阶段暂停人工复核。"
          >
            <Button
              variant={showPipelinePanel ? 'primary' : 'soft'}
              size="sm"
              type="button"
              onClick={() => {
                setShowPipelinePanel((prev) => !prev);
                if (selectedProjectId) void loadPipelineGates(selectedProjectId);
              }}
              disabled={!selectedProjectId}
            >
              <Workflow />
              <span>全流程自动生成</span>
              {pipelineRunning && <Spinner aria-hidden="true" className="size-3" />}
            </Button>
          </Tooltip>
        </div>
      </div>

      {chaptersError && selectedProjectId && (activeSection !== 'generate' || chapters.length > 0) && (
        <Alert variant="danger">
          <AlertTriangle />
          <AlertDescription>加载章节列表失败：{chaptersError}</AlertDescription>
          <AlertAction>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              disabled={chaptersLoading}
              onClick={() => void loadChapters(selectedProjectId)}
            >
              <RefreshCw className={chaptersLoading ? 'animate-spin' : ''} />
              重试加载
            </Button>
          </AlertAction>
        </Alert>
      )}

      {/* 撰写正文页未渲染章节工作台（无项目 / 章节加载中 / 无章节）时，错误在此显示 */}
      {activeSection === 'generate' && !(selectedProjectId && chapters.length > 0) && renderErrorBar()}

      {/* 全流程自动生成抽屉面板 */}
      {showPipelinePanel && selectedProjectId && (
        <Card asChild className="gap-0 overflow-hidden border-[1.5px] border-primary-border py-0 md:py-0">
        <section aria-label="全流程自动生成">
          {/* 浅蓝底叠在卡片白底上 */}
          <CardContent className="bg-primary-soft/30 py-4 md:py-5">
          {/* 手机端：标题与收起按钮占第一行，开关与操作按钮整组换到下一行 */}
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="m-0 inline-flex items-center gap-2 text-base leading-snug font-semibold text-foreground">
                <Workflow className="size-4 text-primary" />
                <span>全流程自动生成</span>
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 max-md:order-last max-md:basis-full md:ml-auto md:gap-2">
              <Label className="cursor-pointer gap-1.5 text-xs font-normal">
                <Checkbox
                  checked={!pipelineSkipGates}
                  onCheckedChange={(checked) => setPipelineSkipGates(checked !== true)}
                />
                <span>每完成一阶段暂停，经人工确认后再继续</span>
              </Label>
              {pipelineRunning ? (
                <Button
                  variant="danger"
                  size="sm"
                  type="button"
                  onClick={() => void handleCancelPipelineTask()}
                >
                  <Square />
                  <span>停止自动生成</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  onClick={() => void handleStartPipeline()}
                >
                  <Play />
                  <span>
                    {nextPipelineStartStage === 'interpret'
                      ? '开始全流程自动生成'
                      : `从「${getPipelineStageLabel(nextPipelineStartStage)}」继续自动生成`}
                  </span>
                </Button>
              )}
              {(!pipelineSkipGates || Boolean(pipelineResumeStage)) && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={pipelineRunning || pipelineGateBusy !== null}
                  onClick={requestResetAllPipelineGates}
                >
                  {pipelineGateBusy === '__all__' ? (
                    <Spinner aria-hidden="true" className="size-3" />
                  ) : (
                    <RotateCcw />
                  )}
                  <span>{pipelineGateBusy === '__all__' ? '重置中...' : '重置审核'}</span>
                </Button>
              )}
            </div>
            <Tooltip content="收起面板" wrapperClassName="md:-ml-1">
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                onClick={() => setShowPipelinePanel(false)}
                aria-label="收起全流程自动生成面板"
              >
                <X />
              </Button>
            </Tooltip>
          </div>

          {pipelineProgress && (
            <div className="mb-3">
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-body">{pipelineProgress.message}</span>
                <span className="font-semibold text-primary">{pipelineProgress.progress}%</span>
              </div>
              <Progress
                aria-label="全流程自动生成进度"
                value={Math.min(100, Math.max(4, pipelineProgress.progress))}
                size="sm"
                track="muted"
              />
            </div>
          )}

          {pipelineMsg && (
            <Alert
              variant={pipelineMsg.type === 'success' ? 'success' : pipelineMsg.type === 'error' ? 'danger' : 'info'}
              className={cn(!pipelineSkipGates || Boolean(pipelineResumeStage) ? 'mb-3' : 'mb-0')}
            >
              <AlertDescription>{pipelineMsg.text}</AlertDescription>
            </Alert>
          )}

          {(!pipelineSkipGates || Boolean(pipelineResumeStage)) && (
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-2.5">
              {(
                pipelineGates.length > 0
                  ? pipelineGates
                  : [
                      { stage: 'interpret_review', label: '招标解读结果确认', status: 'pending' as const },
                      { stage: 'outline_review', label: '标书目录确认', status: 'pending' as const },
                      { stage: 'content_review', label: '章节正文确认', status: 'pending' as const },
                      { stage: 'check_review', label: '合规自检确认', status: 'pending' as const },
                    ]
              ).map((g) => {
                const isConfirmed = g.status === 'confirmed';
                return (
                  <div
                    className={cn(
                      'flex flex-col gap-2 rounded-md border px-3.5 py-3',
                      isConfirmed ? 'border-success-border bg-success-soft/50' : 'bg-card',
                    )}
                    key={g.stage}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-sm font-semibold text-foreground">
                        {getPipelineGateLabel(g.stage, g.label)}
                      </span>
                      <Badge variant={isConfirmed ? 'success' : 'warning'}>
                        {isConfirmed ? '已通过' : '待审核'}
                      </Badge>
                    </div>
                    {isConfirmed ? (
                      <div className="flex justify-end">
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          disabled={pipelineRunning || pipelineGateBusy !== null}
                          onClick={() => void handleResetPipelineGates(g.stage)}
                          className="h-6 text-2xs"
                        >
                          {pipelineGateBusy === g.stage ? (
                            <Spinner aria-hidden="true" className="size-3" />
                          ) : (
                            <RotateCcw />
                          )}
                          <span>{pipelineGateBusy === g.stage ? '重置中...' : '重置'}</span>
                        </Button>
                      </div>
                    ) : (
                      <div className="flex gap-1.5">
                        <Input
                          size="sm"
                          type="text"
                          value={pipelineGateNotes[g.stage] || ''}
                          onChange={(e) => setPipelineGateNotes((prev) => ({ ...prev, [g.stage]: e.target.value }))}
                          placeholder="审核意见（可选）"
                          className="flex-1 h-7"
                        />
                        <Button
                          variant="soft"
                          size="sm"
                          type="button"
                          disabled={pipelineGateBusy !== null}
                          onClick={() => void handleApprovePipelineGate(g.stage)}
                          className="shrink-0 h-7"
                        >
                          {pipelineGateBusy === g.stage ? (
                            <Spinner aria-hidden="true" className="size-3" />
                          ) : (
                            <Check />
                          )}
                          <span>{pipelineGateBusy === g.stage ? '提交中...' : '批准通过'}</span>
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          </CardContent>
        </section>
        </Card>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 1: ① 目录编排与评分覆盖（三区职责分层：顶栏状态推进 / 核对诊断条 / 目录树贴身工具栏）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'outline' && (() => {
        const hasUnsavedOutline = outlineDirty || Boolean(editingNode);
        const templateDrawerPanel = showTemplateDrawer ? (
          <div
            className={cn('bg-muted/50 px-4 py-3.5', outlineNodes.length > 0 && 'border-b border-b-border', outlineNodes.length === 0 ? 'mb-3.5 rounded-lg border' : 'mb-0 rounded-none')}
          >
            <div
              className="mb-2 flex justify-between items-start gap-2.5"
            >
              <div>
                <div
                  className="flex items-center gap-1.5 text-sm font-semibold text-foreground"
                >
                  <Layers className="size-4 text-primary" />
                  常用章节模板
                </div>
                <div className="mt-1 text-xs leading-normal text-muted-foreground">
                  操作后自动保存
                </div>
              </div>
              <Tooltip content="收起">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  type="button"
                  onClick={() => setShowTemplateDrawer(false)}
                  aria-label="收起常用章节模板"
                >
                  <X />
                </Button>
              </Tooltip>
            </div>

            <div
              className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(min(100%,230px),1fr))] gap-2.5"
            >
              {STRUCTURE_TEMPLATES.map((tpl) => {
                const isAppending = structureLoadingKey === `${tpl.key}:append`;
                const isReplacing = structureLoadingKey === `${tpl.key}:replace`;
                const busy = structureLoadingKey !== null;
                return (
                  <div
                    className="flex flex-col justify-between gap-2.5 rounded-md border bg-card px-3.5 py-3 shadow-xs"
                    key={tpl.key}
                  >
                    <div>
                      <div
                        className="mb-1 text-sm font-semibold text-foreground"
                      >
                        {tpl.label}
                      </div>
                      <div
                        className="text-xs leading-normal text-muted-foreground"
                      >
                        {tpl.desc}
                      </div>
                      <div
                        className="mt-1.5 text-2xs leading-normal text-muted-foreground"
                      >
                        {tpl.examples}
                      </div>
                    </div>
                    <div className="flex gap-1.5">
                      <Button
                        variant="soft"
                        size="sm"
                        type="button"
                        disabled={busy || !selectedProjectId}
                        onClick={() => void handleApplyStructureTemplate(tpl.key, 'append')}
                        className="flex-1 h-7 px-2 py-0"
                      >
                        {isAppending ? (
                          <Spinner aria-hidden="true" className="size-3" />
                        ) : (
                          <Plus />
                        )}
                        {isAppending ? '追加中...' : '追加到末尾'}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        disabled={busy || !selectedProjectId}
                        onClick={() => void handleApplyStructureTemplate(tpl.key, 'replace')}
                        className="h-7 px-2 py-0"
                      >
                        {isReplacing ? '替换中...' : '替换目录'}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null;

        return (
        <div className="flex flex-col gap-5">
          {/* Card 1: 大纲编排工作区 */}
          <Card>
          <CardContent>
            {/* Zone 1: 顶部极简标题栏（按当前状态最多展示 2 个主操作，不再堆砌 7 个控件） */}
            <div className="mb-3.5 flex min-w-0 flex-col gap-2">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
                <div className="flex min-w-0 flex-[1_1_200px] items-center gap-2">
                  {hasUnsavedOutline && <Badge variant="warning">有未保存修改</Badge>}
                </div>

                <div className="flex max-w-full flex-wrap items-center gap-2">
                  {outlineNodes.length === 0 ? (
                    <>
                      <Tooltip
                        title="目录生成方式"
                        content="按招标评分项生成可确保每项打分点都有对应章节；按通用结构生成适合无评分表的项目。"
                        wrapperClassName="min-w-0 max-md:w-full"
                      >
                        <Select value={outlineMode} onValueChange={setOutlineMode}>
                          <SelectTrigger size="sm" aria-label="目录生成方式" className="w-full md:w-auto md:min-w-47">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="aligned">按招标评分项生成目录（推荐）</SelectItem>
                            <SelectItem value="free">按通用标书结构生成</SelectItem>
                          </SelectContent>
                        </Select>
                      </Tooltip>
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        onClick={() =>
                          void handleGenerateOutline(
                            outlineFeedback.trim() ? { feedback: outlineFeedback.trim() } : undefined,
                          )
                        }
                        disabled={loading || outlineGenChecking || !selectedProjectId}
                      >
                        {loading || outlineGenChecking ? <Spinner aria-hidden="true" className="size-3.5" /> : <Sparkles />}
                        {loading
                          ? '生成中...'
                          : outlineFeedback.trim()
                            ? '按要求 AI 生成目录'
                            : 'AI 生成目录'}
                      </Button>
                    </>
                  ) : (
                    <>
                      {selectedProjectId && (outlineVersions.length > 0 || hasSavedOutline) && (
                        <Tooltip
                          title="大纲历史版本"
                          content="查看大纲历次修改自动备份快照（最多 20 版），支持结构预览与一键回退。"
                        >
                          <Button
                            variant={showOutlineVersions ? 'soft' : 'secondary'}
                            size="sm"
                            type="button"
                            aria-expanded={showOutlineVersions}
                            onClick={() => {
                              const nextOpen = !showOutlineVersions;
                              setShowOutlineVersions(nextOpen);
                              if (nextOpen && selectedProjectId) {
                                void loadOutlineVersions(selectedProjectId);
                              }
                            }}
                            disabled={loading || !selectedProjectId}
                          >
                            <History />
                            <span>历史版本</span>
                            {outlineVersions.length > 0 && (
                              <TabsCount className={cn(showOutlineVersions && 'bg-primary-soft text-primary')}>
                                {outlineVersions.length}
                              </TabsCount>
                            )}
                          </Button>
                        </Tooltip>
                      )}
                      <Tooltip
                        title="重新生成"
                        content="展开后留空可直接重新生成目录；填写要求则基于当前目录按要求调整（未涉及章节原样保留）。"
                      >
                        <Button
                          variant={showRegenBar ? 'soft' : 'secondary'}
                          size="sm"
                          type="button"
                          aria-expanded={showRegenBar}
                          onClick={() => setShowRegenBar((v) => !v)}
                          disabled={loading || !selectedProjectId}
                        >
                          {loading ? <Spinner aria-hidden="true" className="size-3.5" /> : <RefreshCw />}
                          <span>{loading ? '生成中...' : '重新生成'}</span>
                          {!loading && outlineFeedback.trim() && (
                            <span
                              className="size-1.5 rounded-full bg-primary"
                              aria-hidden="true"
                            />
                          )}
                          {!loading && (showRegenBar ? <ChevronDown /> : <ChevronRight />)}
                        </Button>
                      </Tooltip>
                      {hasUnsavedOutline ? (
                        <>
                          {(hasSavedOutline || chapters.length > 0) && selectedProjectId && (
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() =>
                                openConfirmDialog(
                                  { type: 'discard_outline' },
                                  '将放弃对目录的全部未保存修改，恢复为上次保存的目录。\n\n确定要放弃修改吗？',
                                )
                              }
                              disabled={outlineSaving || loading}
                            >
                              <RotateCcw />
                              放弃修改
                            </Button>
                          )}
                          <Button
                            variant="primary"
                            size="sm"
                            type="button"
                            onClick={handleSaveOutline}
                            disabled={outlineSaving || !selectedProjectId}
                          >
                            {outlineSaving ? <Spinner aria-hidden="true" className="size-3.5" /> : <Save />}
                            {outlineSaving ? '保存中...' : '保存目录修改'}
                          </Button>
                        </>
                      ) : chapters.length > 0 ? (
                        <Button
                          variant="primary"
                          size="sm"
                          type="button"
                          onClick={() => requestSectionChange('generate')}
                        >
                          进入撰写正文 <ArrowRight />
                        </Button>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          type="button"
                          onClick={handleSaveOutline}
                          disabled={outlineSaving || !selectedProjectId}
                        >
                          {outlineSaving ? <Spinner aria-hidden="true" className="size-3.5" /> : <Save />}
                          {outlineSaving ? '保存中...' : '保存并同步目录'}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </div>

            </div>

            {/* 首次生成大纲自定义要求输入框（空态可见，支持自然语言直接指定文件与页码范围） */}
            {outlineNodes.length === 0 && (
              <div className="mb-3 flex flex-col gap-2.5 rounded-lg border bg-muted/50 px-4 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                    <Sparkles className="size-4 text-primary" />
                    <span>生成要求 / 补充意见（选填）</span>
                  </div>
                  {outlineFeedback.trim() && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => setOutlineFeedback('')}
                      disabled={loading}
                      className="h-6.5 px-2 text-xs"
                    >
                      清空
                    </Button>
                  )}
                </div>

                <Textarea
                  rows={2}
                  value={outlineFeedback}
                  disabled={loading}
                  onChange={(e) => setOutlineFeedback(e.target.value)}
                  placeholder="选填：可直接输入大纲要求，例如“把采购需求文件第 12 页到第 25 页的标题作为大纲”或“按技术规范书 5-10 页编排，突出售后与运维保障”..."
                  className="min-h-17"
                />
              </div>
            )}

            {/* C1: 大纲历史版本快照与一键回退面板 */}
            {showOutlineVersions && selectedProjectId && (
              <div className="mb-3 flex flex-col gap-2.5 rounded-lg border bg-muted/50 px-4 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <History className="size-4 text-primary" />
                    <span className="text-sm font-semibold text-foreground">大纲历史版本</span>
                    <Badge variant="neutral" className="tabular-nums">
                      共 {outlineVersions.length} 版
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => void loadOutlineVersions(selectedProjectId)}
                      disabled={outlineVersionsLoading}
                      className="h-6.5 px-2 text-xs"
                    >
                      {outlineVersionsLoading ? <Spinner aria-hidden="true" className="size-3" /> : <RefreshCw />}
                      刷新
                    </Button>
                    <Tooltip content="收起历史版本面板">
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        type="button"
                        onClick={() => {
                          setShowOutlineVersions(false);
                          setPreviewOutlineVersionId(null);
                        }}
                        aria-label="收起大纲历史版本面板"
                      >
                        <X />
                      </Button>
                    </Tooltip>
                  </div>
                </div>

                {outlineVersionsLoading && outlineVersions.length === 0 ? (
                  <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                    <Spinner aria-hidden="true" className="size-3.5" /> 正在加载大纲历史版本...
                  </div>
                ) : outlineVersions.length === 0 ? (
                  <div className="text-xs text-muted-foreground">
                    暂无历史版本快照。每次保存目录修改、AI 重写或套用模板覆盖既有大纲时，系统会自动留存旧版供一键回退（最多保留 20 版）。
                  </div>
                ) : (
                  <div className="flex max-h-80 flex-col gap-2 overflow-y-auto pr-0.5">
                    {outlineVersions.map((ver, idx) => {
                      const srcMeta = getOutlineVersionSourceMeta(ver.source);
                      const isPreviewing = previewOutlineVersionId === ver.version_id;
                      const isRestoring = restoringOutlineVersionId === ver.version_id;
                      const verChapters = Array.isArray(ver.tree?.chapters) ? ver.tree.chapters : [];
                      const summaryTitles =
                        Array.isArray(ver.chapter_titles) && ver.chapter_titles.length > 0
                          ? ver.chapter_titles
                          : verChapters.map((c) => c.title).filter(Boolean);
                      return (
                        <div
                          key={ver.version_id}
                          className="flex flex-col gap-2 rounded-md border bg-card px-3.5 py-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-[1_1_220px] flex-wrap items-center gap-1.5">
                              <span
                                className={cn(
                                  'text-xs font-bold tabular-nums',
                                  idx === 0 ? 'text-primary' : 'text-foreground',
                                )}
                              >
                                #{idx + 1}
                                {idx === 0 ? ' 最新备份' : ''}
                              </span>
                              <Badge variant={srcMeta.tone}>{srcMeta.label}</Badge>
                              {ver.note && (
                                <span className="text-xs font-medium text-body">{ver.note}</span>
                              )}
                              {ver.created_at && (
                                <span
                                  className="text-2xs text-muted-foreground tabular-nums"
                                  title={ver.created_at}
                                >
                                  {formatSnapshotTime(ver.created_at)}
                                </span>
                              )}
                              <Badge variant="neutral" className="tabular-nums">
                                {ver.chapters_count || verChapters.length} 章
                              </Badge>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Button
                                variant={isPreviewing ? 'soft' : 'secondary'}
                                size="sm"
                                type="button"
                                onClick={() =>
                                  setPreviewOutlineVersionId((prev) =>
                                    prev === ver.version_id ? null : ver.version_id,
                                  )
                                }
                                className="h-6.5 px-2.5 py-0 text-xs"
                              >
                                <Eye />
                                {isPreviewing ? '收起结构' : '预览结构'}
                              </Button>
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                disabled={loading || restoringOutlineVersionId !== null}
                                onClick={() => void handleRestoreOutlineVersion(ver.version_id)}
                                className="h-6.5 px-2.5 py-0 text-xs"
                              >
                                {isRestoring ? (
                                  <Spinner aria-hidden="true" className="size-3" />
                                ) : (
                                  <RotateCcw />
                                )}
                                {isRestoring ? '回退中...' : '回退到此版本'}
                              </Button>
                            </div>
                          </div>
                          {summaryTitles.length > 0 && !isPreviewing && (
                            <div className="line-clamp-1 text-xs text-muted-foreground">
                              {summaryTitles.slice(0, 6).join(' / ')}
                              {summaryTitles.length > 6 ? ` 等 ${summaryTitles.length} 章` : ''}
                            </div>
                          )}
                          {isPreviewing && verChapters.length > 0 && (
                            <div className="max-h-52 overflow-y-auto rounded-sm border bg-muted/50 px-3 py-2 text-xs leading-relaxed text-body">
                              {verChapters.map((ch, cIdx) => (
                                <div key={ch.id || cIdx} className="mb-1 last:mb-0">
                                  <div className="font-semibold text-foreground">{ch.title}</div>
                                  {Array.isArray(ch.children) && ch.children.length > 0 && (
                                    <div className="pl-4 text-muted-foreground">
                                      {ch.children.map((sub, sIdx) => (
                                        <div key={sub.id || sIdx}>
                                          · {sub.title}
                                          {Array.isArray(sub.children) && sub.children.length > 0
                                            ? `（${sub.children.map((gc) => gc.title).join(' / ')}）`
                                            : ''}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 按需展开的「重新生成」内联面板（留空直接重新生成，填写要求时基于当前目录增量调整） */}
            {showRegenBar && outlineNodes.length > 0 && (
              <div
                className="mb-3 flex flex-col gap-2.5 rounded-lg border bg-muted/50 px-4 py-3.5"
              >
                {/* 手机端：生成方式下拉与收起按钮占第一行，操作按钮整组换到下一行 */}
                <div
                  className="flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="flex flex-wrap items-center gap-2 max-md:min-w-0 max-md:flex-1">
                    <Select value={outlineMode} disabled={loading} onValueChange={setOutlineMode}>
                      <SelectTrigger size="sm" aria-label="目录生成方式" className="w-full md:w-auto md:min-w-47">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="aligned">按招标评分项生成目录（推荐）</SelectItem>
                        <SelectItem value="free">按通用标书结构生成</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 max-md:order-last max-md:basis-full md:ml-auto">
                    {outlineFeedback.trim() && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        onClick={() => setOutlineFeedback('')}
                        disabled={loading}
                      >
                        清空
                      </Button>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => void handleGenerateOutline({ feedback: outlineFeedback.trim() })}
                      disabled={loading || outlineGenChecking || !selectedProjectId}
                    >
                      {outlineGenChecking ? (
                        <Spinner aria-hidden="true" className="size-3.5" />
                      ) : (
                        <RefreshCw />
                      )}
                      <span>重新生成</span>
                    </Button>
                  </div>
                  <Tooltip content="收起面板" wrapperClassName="md:-ml-1">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      type="button"
                      onClick={() => setShowRegenBar(false)}
                      aria-label="收起重新生成面板"
                    >
                      <X />
                    </Button>
                  </Tooltip>
                </div>

                {/* 贴合标书大纲场景的快捷修改建议胶囊 */}
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_OUTLINE_REVISION_CHIPS.map((chip) => (
                    <Button
                      key={chip}
                      variant="chip"
                      size="sm"
                      type="button"
                      disabled={loading}
                      onClick={() => handleAppendOutlineFeedbackChip(chip)}
                    >
                      <Plus className="size-3" />
                      <span>{chip}</span>
                    </Button>
                  ))}
                </div>

                <Textarea
                  rows={2}
                  value={outlineFeedback}
                  disabled={loading}
                  onChange={(e) => setOutlineFeedback(e.target.value)}
                  placeholder="选填：留空直接重新生成目录；填写则按要求调整（支持说明某文件页码，例如“把采购需求第 12 页到第 25 页的标题作为大纲”或“增加应急保障章节、精简三级子目录”）..."
                  className="min-h-17"
                />
              </div>
            )}

            {/* 大纲生成 / 按意见重写实时进度提示条 */}
            {loading && (
              <Alert variant="info" className="mb-3">
                <Spinner aria-hidden="true" />
                <AlertDescription>
                  {generatingProgress ||
                    (outlineRewriteRunning
                      ? '正在按修改意见重写标书目录，请耐心等待...'
                      : '正在生成标书目录，请耐心等待...')}
                </AlertDescription>
                {outlineTaskId && (
                  <AlertAction>
                    <Button
                      variant="danger"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelOutlineTask()}
                      className="h-6 px-2 py-0 text-2xs"
                    >
                      <Square /> 取消生成
                    </Button>
                  </AlertAction>
                )}
              </Alert>
            )}

            {outlineSaveMsg && (
              <Alert variant={outlineSaveMsg.type === 'success' ? 'success' : 'danger'} className="mb-3.5">
                {outlineSaveMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
                <AlertDescription>{outlineSaveMsg.text}</AlertDescription>
              </Alert>
            )}

            {/* 目录区操作（生成 / 补齐 / 套用模板 / 重新加载）的错误就近显示在目录卡内 */}
            {renderErrorBar('mb-3.5')}

            {/* 标准目录骨架后台异步生成实时进度条 */}
            {structureProgress && (
              <Alert variant="info" className="mb-3">
                <Spinner aria-hidden="true" />
                <AlertDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-semibold">
                    正在应用「{structureProgress.label}」
                  </span>
                  <span className="text-xs opacity-90">
                    {structureProgress.message}
                  </span>
                </AlertDescription>
                <AlertAction className="gap-2.5">
                  <span className="text-xs font-semibold tabular-nums">
                    {structureProgress.progress}%
                    {structureProgress.elapsed > 0 ? ` · ${structureProgress.elapsed}s` : ''}
                  </span>
                  <Button
                    variant="danger"
                    size="sm"
                    type="button"
                    onClick={() => void handleCancelStructureTask()}
                    className="h-6 px-2 py-0 text-2xs"
                  >
                    <Square /> 取消
                  </Button>
                </AlertAction>
                <Progress
                  aria-label="目录模板应用进度"
                  value={Math.min(100, Math.max(8, structureProgress.progress))}
                  className="col-span-full mt-1 h-1.25"
                />
              </Alert>
            )}

            {/* 目录已保存但覆盖率尚未重新核对时的过期提示（未保存修改由头部徽标提示） */}
            {Boolean(scoreCoverage) &&
              outlineCoverageStale &&
              !outlineDirty &&
              outlineNodes.length > 0 &&
              coverageStatus !== 'loading' &&
              !coverageProgress && (
                <Alert variant="info" className="mb-3">
                  <Info />
                  <AlertDescription>
                    目录已调整，请点击下方「重新 AI 核对」更新覆盖结果
                  </AlertDescription>
                </Alert>
              )}

            {/* 评分项漏项核对（防丢分检查）：置于目录树上方，支持实时异步进度条与已落库结果秒级回显 */}
            {selectedProjectId &&
              (outlineNodes.length > 0 ||
                Boolean(scoreCoverage) ||
                Boolean(coverageProgress) ||
                coverageStatus === 'loading' ||
                coverageStatus === 'no_matrix' ||
                coverageStatus === 'error') && (
                <div className="mb-3 flex flex-col gap-3">
                  {(coverageStatus === 'loading' || Boolean(coverageProgress)) && (
                    <Alert variant="info">
                      <Spinner aria-hidden="true" />
                      <AlertDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-semibold">评分项 AI 语义核对中</span>
                        <span className="text-xs opacity-90">
                          {coverageProgress?.message ||
                            'AI 语义核对中，正在对照招标评分细则逐项核对目录漏项...'}
                        </span>
                      </AlertDescription>
                      <AlertAction className="gap-2.5">
                        <span className="text-xs font-semibold tabular-nums">
                          {Math.min(100, Math.max(8, coverageProgress?.progress ?? 8))}%
                          {(coverageProgress?.elapsed ?? 0) > 0
                            ? ` · ${coverageProgress?.elapsed}s`
                            : ''}
                        </span>
                        <Button
                          variant="danger"
                          size="sm"
                          type="button"
                          onClick={() => void handleCancelCoverageTask()}
                          className="h-6 px-2 py-0 text-2xs"
                        >
                          <Square /> 取消
                        </Button>
                      </AlertAction>
                      <Progress
                        aria-label="评分项漏项核对进度"
                        value={Math.min(100, Math.max(8, coverageProgress?.progress ?? 8))}
                        className="col-span-full mt-1 h-1.25"
                      />
                    </Alert>
                  )}

                  {scoreCoverage && coverageStatus === 'error' && coverageInfoMsg && (
                    <Alert variant="warning">
                      <AlertTriangle />
                      <AlertDescription>{coverageInfoMsg}</AlertDescription>
                      <AlertAction>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() =>
                            void evaluateCoverage(selectedProjectId, outlineNodes, false, false, false, true)
                          }
                          disabled={coverageSyncing}
                        >
                          <RefreshCw /> 重新 AI 核对
                        </Button>
                      </AlertAction>
                    </Alert>
                  )}

                  {scoreCoverage ? (
                    <ScoreCoveragePanel
                      scoreCoverage={scoreCoverage}
                      outlineNodes={outlineNodes}
                      syncing={coverageSyncing}
                      feedbackMsg={coverageFeedbackMsg}
                      onAddSectionToOutline={handleAddCoverageSection}
                      onAddAllUncovered={handleAddAllUncoveredSections}
                      onRecheck={() =>
                        void evaluateCoverage(selectedProjectId, outlineNodes, false, false, false, true)
                      }
                      rechecking={coverageStatus === 'loading' || Boolean(coverageProgress)}
                    />
                  ) : coverageStatus === 'loading' || Boolean(coverageProgress) ? null : coverageStatus === 'no_matrix' ? (
                    <Alert variant="info">
                      <Info />
                      <AlertDescription>
                        {coverageInfoMsg || '暂未提取评分细则，完成「招标解读」后可点击「开始 AI 核对」检查目录漏项。'}
                      </AlertDescription>
                      <AlertAction>
                        <Button
                          variant="soft"
                          size="sm"
                          type="button"
                          onClick={() => navigateWithUnsavedGuard('/interpret')}
                        >
                          去「招标解读」提取评分细则 <ArrowRight />
                        </Button>
                      </AlertAction>
                    </Alert>
                  ) : coverageStatus === 'error' ? (
                    <Alert variant="warning">
                      <AlertTriangle />
                      <AlertDescription>{coverageInfoMsg || '评分漏项核对暂时不可用，请稍后重试'}</AlertDescription>
                      <AlertAction>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() =>
                            void evaluateCoverage(selectedProjectId, outlineNodes, false, false, false, true)
                          }
                          disabled={coverageSyncing}
                        >
                          <RefreshCw /> 重新 AI 核对
                        </Button>
                      </AlertAction>
                    </Alert>
                  ) : outlineNodes.length > 0 && coverageStatus === 'idle' ? (
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border bg-muted/50 px-4 py-3">
                      <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Target className="size-4 shrink-0 text-muted-foreground" />
                          <strong className="text-sm text-foreground">评分项漏项核对</strong>
                          <Badge variant="neutral" size="sm">未核对</Badge>
                        </div>
                        <span className="text-xs text-muted-foreground">
                          对照招标文件评分细则，通过 AI 语义逐项核对当前目录是否存在漏项
                        </span>
                      </div>
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        onClick={() =>
                          void evaluateCoverage(selectedProjectId, outlineNodes, false, false, false, true)
                        }
                        disabled={coverageSyncing || loading || outlineGenChecking}
                      >
                        <Sparkles />
                        <span>开始 AI 核对</span>
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}

            {/* 补充条款与格式查漏提醒（已有上方评分核对时不再重复展示评分项） */}
            {outlineRootCoverage && (() => {
              // 优先用带条款号与要求摘要的明细；旧目录数据只有内部 ID 时退回原字段
              const unmappedSp: Array<string | Record<string, unknown>> = scoreCoverage
                ? []
                : Array.isArray(outlineRootCoverage.unmapped_sp_items)
                  ? outlineRootCoverage.unmapped_sp_items
                  : Array.isArray(outlineRootCoverage.unmapped_sp)
                    ? outlineRootCoverage.unmapped_sp
                    : [];
              const unmappedReq: Array<string | Record<string, unknown>> = Array.isArray(outlineRootCoverage.unmapped_req_items)
                ? outlineRootCoverage.unmapped_req_items
                : Array.isArray(outlineRootCoverage.unmapped_req)
                  ? outlineRootCoverage.unmapped_req
                  : [];
              const formatMissing = Array.isArray(outlineRootCoverage.format_missing) ? outlineRootCoverage.format_missing : [];
              if (unmappedSp.length === 0 && unmappedReq.length === 0 && formatMissing.length === 0) {
                return null;
              }
              const summaryParts: string[] = [];
              if (unmappedSp.length > 0) summaryParts.push(`未对应评分项 ${unmappedSp.length} 项`);
              if (unmappedReq.length > 0) summaryParts.push(`未对应 ★/强制条款 ${unmappedReq.length} 项`);
              if (formatMissing.length > 0) summaryParts.push(`疑似缺失标书组成 ${formatMissing.length} 项`);
              // 明细最多列 6 项，超出补「等 N 项」；对象项按「条款号 + 要求前 20 字」展示，不回显原始 JSON
              const formatCoverageList = (list: Array<string | Record<string, unknown>>): string => {
                const labels = list
                  .slice(0, 6)
                  .map((x) => {
                    if (typeof x === 'string') return x;
                    const clause = `${pickString(x, 'marker')}${pickString(x, 'clause_no')}`;
                    const text = pickString(x, 'requirement', 'item', 'title', 'name');
                    const short = text.length > 20 ? `${text.slice(0, 20)}…` : text;
                    return [clause, short].filter(Boolean).join(' ') || pickString(x, 'req_id', 'sp_id', 'id');
                  })
                  .filter(Boolean);
                return `${labels.join('、')}${list.length > 6 ? ` 等 ${list.length} 项` : ''}`;
              };
              return (
                <Collapsible asChild>
                <Alert variant="warning" className="mb-3 block px-3">
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      type="button"
                      className="h-auto max-md:min-h-9 pointer-coarse:min-h-9 w-full justify-start gap-1.5 p-0 text-left text-xs font-semibold whitespace-normal text-current hover:not-disabled:bg-transparent hover:not-disabled:text-current [&[data-state=open]>svg:first-child]:rotate-90"
                    >
                      <ChevronRight className="size-3.5 transition-transform" />
                      <AlertTriangle className="size-3.5" />
                      <span>强制条款与组成查漏提醒：{summaryParts.join(' · ')}</span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="mt-2 flex flex-col gap-1.5 pl-10">
                    {unmappedSp.length > 0 && (
                      <div className="text-xs leading-normal">
                        <strong>尚未对应的评分项（{unmappedSp.length}）：</strong>
                        {formatCoverageList(unmappedSp)}
                      </div>
                    )}
                    {unmappedReq.length > 0 && (
                      <div className="text-xs leading-normal">
                        <strong>尚未对应的 ★/强制条款（{unmappedReq.length}）：</strong>
                        {formatCoverageList(unmappedReq)}
                      </div>
                    )}
                    {formatMissing.length > 0 && (
                      <div className="text-xs leading-normal">
                        <strong>可能缺失的标书必备组成（{formatMissing.length}）：</strong>
                        {formatCoverageList(formatMissing)}
                      </div>
                    )}
                  </CollapsibleContent>
                </Alert>
                </Collapsible>
              );
            })()}

            {/* Zone 3: 大纲树容器（自带贴身结构工具栏 + 末尾新增行，避免所有操作堆在页面顶栏） */}
            {outlineNodes.length > 0 ? (
              <div
                className="overflow-hidden rounded-lg border bg-card"
              >
                {/* 目录树贴身子工具栏：常用模板 / 添加章节 / 折叠展开子节 */}
                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 border-b border-b-border bg-muted/50 px-3 py-2"
                >
                  <span
                    className="text-xs font-semibold text-muted-foreground tabular-nums"
                  >
                    {outlineNodes.length} 章 · {countOutlineNodes(outlineNodes)} 节
                  </span>
                  {/* 两组：编辑目录（模板、添加章节）与视图（折叠子节）；放不下时以组为单位换行 */}
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                  <div className="flex flex-nowrap items-center gap-1.5">
                    <Tooltip
                      title="常用章节模板"
                      content={`内置${STRUCTURE_TEMPLATES.map((tpl) => tpl.label).join('、')}共 ${STRUCTURE_TEMPLATES.length} 套模板，可追加到当前目录或替换整个目录。`}
                    >
                      <Button
                        variant={showTemplateDrawer ? 'soft' : 'secondary'}
                        size="sm"
                        type="button"
                        aria-expanded={showTemplateDrawer}
                        onClick={() => setShowTemplateDrawer((v) => !v)}
                        disabled={!selectedProjectId}
                        className="h-6.5 px-2.5 py-0 text-xs"
                      >
                        <Layers />
                        常用章节模板
                        {showTemplateDrawer ? <ChevronDown /> : <ChevronRight />}
                      </Button>
                    </Tooltip>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={handleAddRootOutlineNode}
                      className="h-6.5 px-2.5 py-0 text-xs"
                    >
                      <Plus /> 添加章节
                    </Button>
                  </div>
                    {outlineParentIds.length > 0 && (
                      <Tooltip content={allOutlineCollapsed ? '展开全部子章节' : '折叠全部子章节'}>
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={handleToggleAllOutlineCollapse}
                          className="h-6.5 px-2 py-0 text-xs"
                        >
                          {allOutlineCollapsed ? <ChevronRight /> : <ChevronDown />}
                          <span>{allOutlineCollapsed ? '展开子节' : '折叠子节'}</span>
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                </div>

                {/* 点击「常用章节模板」直接在此处展开，所见即所得 */}
                {templateDrawerPanel}

                <div className="p-2">
                  <DndContext
                    sensors={outlineSensors}
                    collisionDetection={closestCenter}
                    onDragStart={handleOutlineDragStart}
                    onDragMove={handleOutlineDragMove}
                    onDragOver={handleOutlineDragOver}
                    onDragCancel={handleOutlineDragCancel}
                    onDragEnd={handleOutlineDragEnd}
                    accessibility={outlineDndAccessibility}
                  >
                    <SortableContext
                      items={flatVisibleOutlineItems.map((item) => item.id)}
                      strategy={verticalListSortingStrategy}
                    >
                      {flatVisibleOutlineItems.map((item) => renderOutlineNode(item))}
                    </SortableContext>
                  </DndContext>

                  {/* 目录末尾就地新增入口 */}
                  <Button
                    ref={outlineBottomAddRef}
                    variant="ghost"
                    type="button"
                    onClick={handleAddRootOutlineNode}
                    className="mt-2 w-full border-dashed border-input bg-muted/50 text-xs [&_svg:not([class*='size-'])]:size-3.5"
                  >
                    <Plus />
                    <span>在目录末尾添加一级章节</span>
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {templateDrawerPanel}
                <Empty className="gap-2.5 border border-dashed border-input bg-muted/50">
                  <ListTree className="size-7 text-muted-foreground/70" />
                  <EmptyDescription className="max-w-135">
                    {outlineResult
                      ? '目录解析结果为空，请重新生成或手动添加章节'
                      : outlineDirty && (hasSavedOutline || chapters.length > 0)
                        ? '目录已清空（未保存）'
                        : '暂无标书目录'}
                  </EmptyDescription>
                  {selectedProjectId && (
                    <EmptyContent className="gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        onClick={handleAddRootOutlineNode}
                      >
                        <Plus />
                        添加章节
                      </Button>
                      {!showTemplateDrawer && (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => setShowTemplateDrawer(true)}
                        >
                          <Layers />
                          常用章节模板
                        </Button>
                      )}
                      {(hasSavedOutline || chapters.length > 0) && (
                        <Button
                          variant="soft"
                          size="sm"
                          type="button"
                          onClick={() => {
                            if (outlineDirty) {
                              openConfirmDialog(
                                { type: 'reload_outline' },
                                '将放弃对目录的全部未保存修改，重新加载上次保存的目录。\n\n确定要继续吗？',
                              );
                              return;
                            }
                            void loadOutline(selectedProjectId, true);
                          }}
                          disabled={loading}
                        >
                          <RotateCcw />
                          重新加载已存目录
                        </Button>
                      )}
                    </EmptyContent>
                  )}
                </Empty>
              </>
            )}

            {/* 底部折叠依据与长目录底端快捷推进（仅大纲较长时在底端重复推进/保存，短目录不冗余） */}
            {(outlineBasis || outlineNodes.length >= 6) && (
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mt-3.5">
              <div className="flex flex-wrap items-center gap-4">
                {outlineBasis && (
                  <Collapsible>
                    <CollapsibleTrigger asChild>
                      <Button
                        variant="link"
                        type="button"
                        className="gap-1 text-xs whitespace-normal max-md:min-h-9 pointer-coarse:min-h-9 [&[data-state=open]>svg]:rotate-90"
                      >
                        <ChevronRight className="size-3.5 transition-transform" />
                        <span>
                          查看生成依据（{outlineBasis.mode === 'aligned' ? '按评分项生成' : '通用结构'} · 匹配{' '}
                          {outlineBasis.matchedCount} 项）
                        </span>
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent
                      className="mt-2 max-w-180 rounded-md border bg-muted/50 p-3"
                    >
                      {outlineBasis.scoringItems.length > 0 ? (
                        <div className="flex flex-col gap-1.5">
                          {outlineBasis.scoringItems.map((item, idx) => (
                            <div
                              className="flex flex-wrap items-center gap-2 rounded-sm border bg-card px-2.5 py-1.5 text-xs"
                              key={idx}
                            >
                              <span
                                className="min-w-0 font-semibold text-success-strong md:min-w-30"
                              >
                                {item.item}
                              </span>
                              <span className="text-muted-foreground">→</span>
                              <span className="text-body">{String(item.score)}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="text-xs text-muted-foreground">
                          通用结构或自定义目录：未绑定初始评分映射，请结合上方「评分项漏项核对」查漏补缺。
                        </div>
                      )}
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>

              {outlineNodes.length >= 6 && (
                hasUnsavedOutline ? (
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={handleSaveOutline}
                    disabled={outlineSaving || !selectedProjectId}
                  >
                    {outlineSaving ? <Spinner aria-hidden="true" className="size-3.5" /> : <Save />}
                    {outlineSaving ? '保存中...' : '保存目录修改'}
                  </Button>
                ) : chapters.length > 0 ? (
                  <Button
                    variant="soft"
                    size="sm"
                    type="button"
                    onClick={() => requestSectionChange('generate')}
                  >
                    目录就绪，进入「② 撰写章节正文」 <ArrowRight />
                  </Button>
                ) : null
              )}
            </div>
            )}
          </CardContent>
          </Card>
        </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 2: ② 章节正文生成与精修（左右双栏 Master-Detail 工作台）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'generate' && (
        <>
          {!selectedProjectId ? (
            <Card className="py-0 md:py-0">
              <Empty className="gap-2.5 px-6 py-14">
                <BookOpen className="size-8 text-muted-foreground/70" />
                <p className="text-base text-muted-foreground">请先在顶部选择项目</p>
              </Empty>
            </Card>
          ) : chaptersLoading && chapters.length === 0 ? (
            <Card className="py-0 md:py-0">
              <Empty className="gap-2.5 px-6 py-14">
                <Spinner aria-hidden="true" className="size-7 text-primary" />
                <p className="text-base text-muted-foreground">正在加载章节列表...</p>
              </Empty>
            </Card>
          ) : chaptersError && chapters.length === 0 ? (
            <Card className="py-0 md:py-0">
              <Empty className="px-6 py-14">
                <EmptyHeader>
                  <EmptyMedia>
                    <AlertTriangle className="size-8 text-destructive" />
                  </EmptyMedia>
                  <EmptyTitle>加载章节列表失败</EmptyTitle>
                  <EmptyDescription className="max-w-115">{chaptersError}</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void loadChapters(selectedProjectId)}
                  >
                    <RefreshCw /> 重试加载章节
                  </Button>
                </EmptyContent>
              </Empty>
            </Card>
          ) : chapters.length === 0 ? (
            <Card className="py-0 md:py-0">
              <Empty className="px-6 py-14">
                <EmptyHeader>
                  <EmptyMedia>
                    <BookOpen className="size-8.5 text-muted-foreground/70" />
                  </EmptyMedia>
                  <EmptyTitle>暂无章节列表</EmptyTitle>
                  <EmptyDescription className="max-w-115">
                    请先在「① 编排标书目录」中生成并保存标书目录。
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button
                    variant="primary"
                    type="button"
                    onClick={() => setActiveSection('outline')}
                  >
                    前往「① 编排标书目录」 <ArrowRight />
                  </Button>
                </EmptyContent>
              </Empty>
            </Card>
          ) : (
            <div
              className={cn('grid grid-cols-1 items-start gap-3 md:gap-4', !chapterSidebarCollapsed && 'md:grid-cols-[276px_minmax(0,1fr)]')}
            >
              {/* 左侧栏 (桌面 276px 可收起；手机端为左侧抽屉)：章节目录、生成模式与批量生成 */}
              {(() => {
                const chapterSidebarBody = (
              <>
                {/* 进度概览 + 主批量按钮 */}
                <div className="flex flex-col shrink-0 gap-2 px-3.5 pt-3.5 pb-3">
                  <div
                    className="flex justify-between items-center gap-1.5"
                  >
                    <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                      <span
                        className="text-base font-semibold text-foreground"
                      >
                        章节目录
                      </span>
                      <span
                        className={cn('text-2xs font-semibold tabular-nums', completedChaptersCount === chapters.length ? 'text-success-strong' : 'text-primary')}
                      >
                        {completedChaptersCount}/{chapters.length} 章 · {totalGeneratedWords.toLocaleString()} 字
                      </span>
                    </div>
                    <Tooltip
                      content={isMobile ? '关闭章节目录抽屉' : '收起左侧目录栏，正文区域全宽展开'}
                      wrapperClassName="shrink-0"
                    >
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        onClick={() =>
                          isMobile ? setMobileChapterDrawerOpen(false) : setChapterSidebarCollapsed(true)
                        }
                        aria-label={isMobile ? '关闭章节目录' : '收起章节目录'}
                        className="h-6 px-1.5 py-0 text-2xs max-md:px-2"
                      >
                        {isMobile ? (
                          <>
                            <X />
                            <span>关闭</span>
                          </>
                        ) : (
                          '收起'
                        )}
                      </Button>
                    </Tooltip>
                  </div>
                  <Progress
                    aria-label="章节完成进度"
                    value={chapters.length > 0 ? Math.round((completedChaptersCount / chapters.length) * 100) : 0}
                    tone={completedChaptersCount === chapters.length ? 'success' : 'primary'}
                    track="muted"
                    className="h-1.25"
                  />

                  {batchRunning ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled
                      className="w-full"
                    >
                      <Spinner aria-hidden="true" className="size-3" /> 批量生成中...
                    </Button>
                  ) : (
                    <Tooltip
                      display="block"
                      title="一键生成未完成章节"
                      content="按当前写作设置自动生成所有尚未完成的章节，不会覆盖已有正文。"
                    >
                      <Button
                        variant={pendingChaptersCount > 0 && !hasActiveChapterTasks ? 'soft' : 'secondary'}
                        size="sm"
                        type="button"
                        onClick={() => void handleBatchGenerate(false)}
                        disabled={hasActiveChapterTasks || pendingChaptersCount === 0}
                        className="w-full"
                      >
                        <Play />
                        {hasActiveChapterTasks
                          ? '单章生成中...'
                          : pendingChaptersCount === 0
                            ? '全部章节已生成'
                            : `一键生成未完成章节 (${pendingChaptersCount})`}
                      </Button>
                    </Tooltip>
                  )}
                </div>

                {/* 默认折叠的写作与配图设置条（收起后左侧目录区更清爽） */}
                <Collapsible
                  open={showBatchSettings}
                  onOpenChange={setShowBatchSettings}
                  className="shrink-0 border-t border-t-border border-b border-b-border bg-muted/50"
                >
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      type="button"
                      className="h-9 w-full justify-between gap-2 rounded-none px-3.5 text-left text-xs font-normal hover:not-disabled:bg-muted md:h-auto md:py-2"
                    >
                      <span
                        className="inline-flex min-w-0 items-center gap-1.5"
                      >
                        <SlidersHorizontal className="size-3 text-primary" />
                        <span className="truncate">
                          {GEN_MODE_SHORT_LABELS[genMode] || GEN_MODE_SHORT_LABELS.A} · 自动配图{enableIllustration ? '开' : '关'}
                        </span>
                      </span>
                      <span
                        className="inline-flex shrink-0 items-center gap-0.5 font-medium text-primary"
                      >
                        {showBatchSettings ? '收起' : '写作设置'}
                        {showBatchSettings ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                      </span>
                    </Button>
                  </CollapsibleTrigger>

                  <CollapsibleContent>
                    <div
                      className="flex flex-col gap-2 px-3.5 pt-0 pb-3"
                    >
                      <div>
                        <Label
                          className="mb-1 text-2xs text-muted-foreground"
                          htmlFor="gen-mode-select"
                        >
                          章节编写方式
                        </Label>
                        <Select
                          value={genMode}
                          onValueChange={setGenMode}
                          disabled={isCurrentChapterStreaming || batchRunning}
                        >
                          <SelectTrigger id="gen-mode-select" size="sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="A">结合企业知识库 + 目录编写（推荐）</SelectItem>
                            <SelectItem value="B">严格仅用企业知识库（客观资质专用）</SelectItem>
                            <SelectItem value="C">按招标要求与目录编写（无需知识库）</SelectItem>
                            <SelectItem value="D">自由发散扩充构思（亮点方案适用）</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      <div
                        className={cn(
                          'flex flex-col gap-1.5 rounded-sm border bg-card px-2.5 py-2',
                          enableIllustration && !aiImageStatus.effectiveConfigured ? 'border-warning' : 'border-border',
                        )}
                      >
                        <Label
                          className={cn('items-start gap-2 text-xs font-semibold text-foreground', isCurrentChapterStreaming || batchRunning ? 'cursor-not-allowed' : 'cursor-pointer')}
                        >
                          <Checkbox
                            className="mt-px"
                            checked={enableIllustration}
                            onCheckedChange={(checked) => setEnableIllustration(checked === true)}
                            disabled={isCurrentChapterStreaming || batchRunning}
                          />
                          <span>生成正文时自动配图（每章 1 张）</span>
                        </Label>
                        <div
                          className="flex flex-wrap items-center justify-between gap-1.5 pl-5 text-2xs"
                        >
                          {(aiImageProvidersLoading || !aiImageStatus.effectiveConfigured) && (
                            <span
                              className={cn('leading-snug', aiImageProvidersLoading ? 'text-muted-foreground' : 'text-warning-strong')}
                            >
                              {aiImageProvidersLoading ? '读取配图模型...' : '未配置 AI 配图'}
                            </span>
                          )}
                          {!aiImageProvidersLoading && !aiImageStatus.effectiveConfigured ? (
                            canManageLlm ? (
                              <Button
                                variant="link"
                                type="button"
                                onClick={() => navigateWithUnsavedGuard('/settings?tab=llm')}
                                className="text-2xs font-semibold underline max-md:min-h-9 pointer-coarse:min-h-9"
                              >
                                前往模型配置
                              </Button>
                            ) : (
                              <span className="text-2xs text-muted-foreground">
                                请联系管理员配置
                              </span>
                            )
                          ) : (
                            <Button
                              variant="link"
                              type="button"
                              onClick={() => {
                                setActiveToolDrawer('illustration');
                                if (isMobile) setMobileChapterDrawerOpen(false);
                              }}
                              className="text-2xs font-normal max-md:min-h-9 pointer-coarse:min-h-9"
                            >
                              调整配图参数
                            </Button>
                          )}
                        </div>
                      </div>

                      {!batchRunning && completedChaptersCount > 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => {
                            if (isMobile) setMobileChapterDrawerOpen(false);
                            openConfirmDialog(
                              { type: 'batch_force_regenerate' },
                              `将重新生成全部 ${chapters.length} 章${
                                enableIllustration ? '（含配图）' : ''
                              }，原正文会先备份到「历史版本」，可回退。`,
                            );
                          }}
                          disabled={hasActiveChapterTasks || chapters.length === 0}
                          className="w-full border border-dashed border-input text-xs hover:not-disabled:border hover:not-disabled:border-dashed hover:not-disabled:border-input"
                        >
                          <RefreshCw /> 重新生成全部章节 ({chapters.length})
                        </Button>
                      )}
                    </div>
                  </CollapsibleContent>
                </Collapsible>

                {/* 独立滚动章节目录列表（生成期间始终允许自由切换查看任意章节） */}
                <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain p-2 md:min-h-30 md:flex-auto">
                  {chapters.map((ch, idx) => {
                    const isActive = ch.id === selectedChapterId;
                    const isGenerated = isChapterCompleted(ch.status);
                    const isPartial = ch.status === 'partial';
                    const batchActiveInfo = batchRunning ? batchActiveChapterMap.get(ch.id) : undefined;
                    const isChBatchIllustrating = Boolean(
                      batchActiveInfo && batchActiveInfo.phase === 'illustration',
                    );
                    const isChBatchContent = Boolean(
                      batchActiveInfo && batchActiveInfo.phase !== 'illustration',
                    );
                    const chManualImageTask = aiImageTasksByChapter[ch.id];
                    const isChIllustrating = Boolean(isChBatchIllustrating || chManualImageTask);
                    const isChGenerating = Boolean(
                      ch.id in activeChapterTasks ||
                        activeSseChapterId === ch.id ||
                        isChBatchContent ||
                        (batchRunning &&
                          batchCurrentChapterId === ch.id &&
                          !batchActiveChapterMap.has(ch.id)),
                    );
                    const chGeneratingLabel = isChBatchContent && batchActiveInfo!.chars > 0
                      ? `生成中（${batchActiveInfo!.chars.toLocaleString()} 字）`
                      : '生成中...';
                    const showSupplementTag =
                      Boolean(ch.has_supplement) || (isActive && Boolean(chapterSupplement.trim()));
                    const showIllustrationTag =
                      Boolean((ch as ChapterInfo & { has_illustration?: boolean }).has_illustration) ||
                      (isActive && (chapterHasIllustration || Boolean(chapterIllustrationUrl)));
                    const dotClass = isGenerated ? 'bg-success' : isPartial ? 'bg-warning' : 'bg-input';
                    const chSubs = getSidebarSubsectionsForChapter(ch);
                    const hasChSubs = chSubs.length > 0;
                    const completedSubCount = chSubs.filter((s) => s.has_content).length;
                    const isChExpanded = Boolean(hasChSubs && expandedSidebarChapterIds[ch.id]);
                    const chSelectedCount = isActive ? validTargetSubNodeIds.length : 0;

                    return (
                      <div key={ch.id} className="flex flex-col">
                        <div
                          className={cn(
                            'flex items-stretch rounded-md border border-transparent transition-colors',
                            isActive
                              ? 'border-primary-border bg-primary-soft/50 shadow-[inset_3px_0_0_var(--primary)]'
                              : 'hover:border-border hover:bg-muted/50',
                          )}
                        >
                          {hasChSubs && (
                            <Tooltip
                              disabled={!canHover}
                              wrapperClassName="flex shrink-0 items-stretch"
                              content={
                                isChExpanded
                                  ? '收起小节树'
                                  : `展开 ${chSubs.length} 个小节（勾选限定局部生成/重写范围）`
                              }
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedSidebarChapterIds((prev) => ({
                                    ...prev,
                                    [ch.id]: !prev[ch.id],
                                  }))
                                }
                                aria-expanded={isChExpanded}
                                aria-label={isChExpanded ? `收起 ${ch.title} 小节` : `展开 ${ch.title} 小节`}
                                className="flex w-6 shrink-0 cursor-pointer items-start justify-center rounded-l-md pt-2.5 text-muted-foreground transition-colors hover:bg-muted/80 hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                              >
                                {isChExpanded ? (
                                  <ChevronDown className="size-3.5" />
                                ) : (
                                  <ChevronRight className="size-3.5" />
                                )}
                              </button>
                            </Tooltip>
                          )}
                          <Tooltip
                            display="block"
                            placement="right"
                            wrapperClassName="min-w-0 flex-1"
                            content={
                              isChGenerating
                                ? `${ch.title}（${chGeneratingLabel}，点击可查看进度）`
                                : isChIllustrating
                                  ? `${ch.title}（正文已可读，后台正在生成 AI 配图）`
                                  : hasChSubs
                                    ? `${ch.title}（含 ${chSubs.length} 个小节，可点左侧箭头展开并勾选作用范围）`
                                    : ch.title
                            }
                          >
                            <Button
                              variant="ghost"
                              type="button"
                              onClick={() => requestChapterChange(ch.id)}
                              aria-current={isActive ? 'true' : undefined}
                              className={cn(
                                'block h-auto w-full rounded-md py-2 pr-2.5 text-left font-normal whitespace-normal text-body hover:not-disabled:bg-transparent',
                                hasChSubs ? 'pl-1' : 'pl-2.5',
                              )}
                            >
                              <div className="flex items-start gap-2">
                                {isChGenerating ? (
                                  <Spinner
                                    aria-hidden="true"
                                    className="mt-1 size-3 text-primary"
                                  />
                                ) : (
                                  <span
                                    className={cn('mt-1.5 size-1.75 shrink-0 rounded-full', dotClass)}
                                    aria-hidden="true"
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div
                                    className={cn(
                                      'text-sm leading-snug break-words',
                                      isActive ? 'font-semibold text-primary-strong' : 'font-medium text-foreground',
                                    )}
                                  >
                                    <span
                                      className={cn('mr-1 tabular-nums', isActive ? 'text-primary' : 'text-muted-foreground')}
                                    >
                                      {idx + 1}.
                                    </span>
                                    {ch.title}
                                  </div>

                                  <div className="mt-1 flex flex-wrap items-center justify-between gap-1.5">
                                    <span
                                      className={cn(
                                        'text-2xs tabular-nums',
                                        isChGenerating
                                          ? 'text-primary'
                                          : isGenerated
                                            ? 'text-success-strong'
                                            : isPartial
                                              ? 'text-warning-strong'
                                              : 'text-muted-foreground',
                                        isChGenerating || isGenerated || isPartial ? 'font-medium' : 'font-normal',
                                      )}
                                    >
                                      {isChGenerating
                                        ? chGeneratingLabel
                                        : isGenerated
                                          ? `已生成 · ${(ch.word_count || 0).toLocaleString()} 字`
                                          : isPartial
                                            ? `未完成草稿 · ${(ch.word_count || 0).toLocaleString()} 字`
                                            : '待生成'}
                                      {hasChSubs ? ` · ${completedSubCount}/${chSubs.length} 节` : ''}
                                    </span>
                                    {(chSelectedCount > 0 || isChIllustrating || showSupplementTag || showIllustrationTag || (ch.revision_count || 0) > 0) && (
                                      <div className="inline-flex shrink-0 items-center gap-1">
                                        {chSelectedCount > 0 && (
                                          <span className="rounded-full bg-primary-soft px-1.5 py-0 text-2xs font-medium text-primary-strong tabular-nums">
                                            已选{chSelectedCount}
                                          </span>
                                        )}
                                        {isChIllustrating && (
                                          <Tooltip disabled={!canHover} content="后台正在为本章生成 AI 配图，正文可正常阅读与编辑">
                                            <span className="inline-flex items-center gap-0.5 rounded-full border border-primary-border bg-primary-soft px-1.5 py-0 text-2xs font-medium text-primary tabular-nums">
                                              <Spinner aria-hidden="true" className="size-3" />
                                              {chManualImageTask ? `${chManualImageTask.progress}%` : '配图'}
                                            </span>
                                          </Tooltip>
                                        )}
                                        {showIllustrationTag && !isChIllustrating && (
                                          <Tooltip disabled={!canHover} content="本章已绑定 AI 配图">
                                            <span className="inline-flex items-center gap-0.5 rounded-full bg-success-soft px-1.5 py-0 text-2xs font-medium text-success-strong">
                                              <ImageIcon className="size-3" /> 图
                                            </span>
                                          </Tooltip>
                                        )}
                                        {showSupplementTag && (
                                          <Tooltip disabled={!canHover} content="本章已填写补充素材">
                                            <span className="rounded-full bg-primary-soft px-1.5 py-0 text-2xs font-medium text-primary">
                                              素材
                                            </span>
                                          </Tooltip>
                                        )}
                                        {(ch.revision_count || 0) > 0 && (
                                          <Tooltip disabled={!canHover} content={`本章已记录 ${ch.revision_count} 条历史修改建议`}>
                                            <span className="rounded-full bg-violet-soft px-1.5 py-0 text-2xs font-medium text-violet tabular-nums">
                                              意见{ch.revision_count}
                                            </span>
                                          </Tooltip>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </div>
                            </Button>
                          </Tooltip>
                        </div>

                        {/* 按需展开的 2 / 3 / 4 级小节作用范围树（仅勾选限定生成/重写范围，保持右侧统一整章工作台） */}
                        {isChExpanded && (() => {
                          const chOutlineNode = getOutlineNodeForChapter(ch);
                          const chSelectorItems: ChapterSubtreeSelectorItem[] =
                            buildChapterSubtreeSelectorItems(chOutlineNode, chSubs);
                          const chUnwrittenLeafIds = chSubs
                            .filter((s) => !s.has_content)
                            .map((s) => s.sub_node_id);
                          const chSelectedSet = isActive
                            ? validTargetSubNodeSet
                            : EMPTY_TARGET_SUB_NODE_SET;
                          const treeDisabled =
                            isChGenerating || (isActive && isCurrentChapterStreaming);

                          return (
                            <div
                              role="group"
                              aria-label={`${ch.title} 小节作用范围树`}
                              className="mt-1 mb-1.5 ml-3 flex flex-col gap-0.5 border-l border-border/80 pl-2"
                            >
                              {(chUnwrittenLeafIds.length > 0 || chSelectedCount > 0) && (
                                <div className="mb-0.5 flex items-center justify-between gap-1 px-1 text-[11px] leading-tight text-muted-foreground">
                                  <span className="truncate tabular-nums">
                                    {chSelectedCount > 0
                                      ? `已选 ${chSelectedCount}/${chSubs.length} 节`
                                      : '勾选限定范围'}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-1">
                                    {chUnwrittenLeafIds.length > 0 && (
                                      <button
                                        type="button"
                                        disabled={treeDisabled}
                                        onClick={() =>
                                          switchChapterWithTargetSubNodes(ch.id, chUnwrittenLeafIds)
                                        }
                                        className="cursor-pointer rounded-xs px-1 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary-soft hover:text-primary-strong disabled:cursor-not-allowed disabled:opacity-50"
                                      >
                                        勾选待写
                                      </button>
                                    )}
                                    {chSelectedCount > 0 && (
                                      <button
                                        type="button"
                                        disabled={treeDisabled}
                                        onClick={() => setSelectedTargetSubNodeIds([])}
                                        className="cursor-pointer rounded-xs px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                                      >
                                        清空({chSelectedCount})
                                      </button>
                                    )}
                                  </div>
                                </div>
                              )}

                              {chSelectorItems.map((item) => {
                                const indentPx = Math.max(0, item.depth - 2) * 12;
                                const selectedInItem = item.leafIds.filter((id) =>
                                  chSelectedSet.has(id),
                                ).length;
                                const isAllSelected =
                                  item.leafIds.length > 0 && selectedInItem === item.leafIds.length;
                                const isPartialSelected =
                                  item.isGroup && selectedInItem > 0 && !isAllSelected;
                                const checkedState: boolean | 'indeterminate' = isAllSelected
                                  ? true
                                  : isPartialSelected
                                    ? 'indeterminate'
                                    : false;
                                const nodeDotClass = item.isGroup
                                  ? item.allWritten
                                    ? 'bg-success'
                                    : item.hasContent
                                      ? 'bg-warning'
                                      : 'bg-muted-foreground/40'
                                  : item.hasContent
                                    ? 'bg-success'
                                    : 'bg-muted-foreground/40';
                                const levelLabel =
                                  item.depth === 2
                                    ? '二级'
                                    : item.depth === 3
                                      ? '三级'
                                      : item.depth === 4
                                        ? '四级'
                                        : `${item.depth}级`;
                                const tooltipText = item.isGroup
                                  ? `${levelLabel}分组 · ${item.title}（${item.writtenLeafCount}/${item.totalLeafCount} 节已写${item.wordCount > 0 ? `，共 ${item.wordCount.toLocaleString()} 字` : ''}）· 点击勾选/取消其下全部子节`
                                  : `${levelLabel}小节 · ${item.title}（${item.hasContent ? `已写 ${item.wordCount.toLocaleString()} 字` : '待写'}）· 点击勾选/取消作用范围`;
                                const checkboxId = `sidebar-sub-${ch.id}-${item.id}`;

                                return (
                                  <div
                                    key={`${ch.id}-${item.id}`}
                                    style={{ paddingLeft: indentPx > 0 ? `${indentPx}px` : undefined }}
                                  >
                                    <Tooltip
                                      disabled={!canHover}
                                      display="block"
                                      placement="right"
                                      content={tooltipText}
                                    >
                                      <Label
                                        htmlFor={checkboxId}
                                        className={cn(
                                          'flex w-full cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs leading-snug font-normal transition-colors select-none',
                                          isAllSelected
                                            ? 'bg-primary-soft/75 text-primary-strong'
                                            : isPartialSelected
                                              ? 'bg-primary-soft/35 text-foreground'
                                              : 'text-foreground hover:bg-muted/70',
                                          treeDisabled && 'cursor-not-allowed opacity-55',
                                        )}
                                      >
                                        <Checkbox
                                          id={checkboxId}
                                          checked={checkedState}
                                          disabled={treeDisabled}
                                          onCheckedChange={() =>
                                            toggleGroupLeafSelection(ch.id, item.leafIds)
                                          }
                                          aria-label={`选择${item.title}`}
                                          className="size-3.5 [&_svg]:size-3"
                                        />
                                        <span
                                          className={cn('size-1.5 shrink-0 rounded-full', nodeDotClass)}
                                          aria-hidden="true"
                                        />
                                        <span
                                          className={cn(
                                            'min-w-0 flex-1 truncate',
                                            item.isGroup ? 'font-medium' : 'font-normal',
                                            isAllSelected && 'font-medium text-primary-strong',
                                          )}
                                        >
                                          {item.title}
                                        </span>
                                        <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                                          {item.hasContent && item.wordCount > 0
                                            ? `${item.wordCount.toLocaleString()}字`
                                            : item.isGroup && item.hasContent
                                              ? `${item.writtenLeafCount}/${item.totalLeafCount}`
                                              : '待写'}
                                        </span>
                                      </Label>
                                    </Tooltip>
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              </>
                );
                if (isMobile) {
                  return (
                    <Sheet open={mobileChapterDrawerOpen} onOpenChange={setMobileChapterDrawerOpen}>
                      <SheetContent
                        side="left"
                        showCloseButton={false}
                        className="w-[min(320px,88vw)] pb-[env(safe-area-inset-bottom,0px)]"
                      >
                        <SheetTitle className="sr-only">章节目录</SheetTitle>
                        {chapterSidebarBody}
                      </SheetContent>
                    </Sheet>
                  );
                }
                if (chapterSidebarCollapsed) return null;
                return (
                  <Card className="sticky top-3 max-h-[calc(100vh-var(--header-height)-24px)] gap-0 overflow-hidden py-0 md:py-0">
                    {chapterSidebarBody}
                  </Card>
                );
              })()}

              {/* 右侧栏 (1fr)：专注型章节创作与精修工作台 */}
              <div className="flex min-w-0 flex-col gap-3.5">
                {/* 后台受控并发批量生成进度卡片（不锁目录，完成一章可立即点击查看） */}
                {batchRunning && batchProgress && (
                  <Alert variant="info">
                    <Spinner aria-hidden="true" />
                    <AlertDescription className="tabular-nums">
                      <div>
                        正在批量生成正文 · 已完成 <strong>{batchProgress.completed} / {batchProgress.total}</strong> 章
                        {batchActiveChapters.length === 0 && batchProgress.title ? (
                          <>
                            {' '}· 正在生成《<strong>{batchProgress.title}</strong>》
                          </>
                        ) : null}
                      </div>
                      {batchProgress.message && (
                        <div className="mt-0.5 text-xs opacity-90">
                          {batchProgress.message}
                        </div>
                      )}
                    </AlertDescription>
                    <AlertAction>
                      <Button
                        variant="danger"
                        size="sm"
                        type="button"
                        onClick={() => void handleStopBatch()}
                        disabled={batchStopping}
                        className="h-6 px-2 py-0 text-2xs"
                      >
                        {batchStopping ? <Spinner aria-hidden="true" className="size-3" /> : <Square />}
                        {batchStopping ? '停止中...' : '停止批量生成'}
                      </Button>
                    </AlertAction>
                    <Progress
                      aria-label="批量生成进度"
                      value={Math.min(100, Math.max(4, batchProgress.progress))}
                      className="col-span-full mt-1 h-1.25"
                    />
                    {batchActiveChapters.length > 0 && (
                      <div className="col-span-full mt-1 flex flex-wrap gap-1.5">
                        {batchActiveChapters.map((item) => (
                          <Tooltip
                            key={item.chapter_id}
                            content={
                              item.subProgress
                                ? `《${item.title}》：${item.subProgress}（点击查看实时进度）`
                                : `点击查看《${item.title}》实时生成进度`
                            }
                          >
                            <Button
                              variant="ghost"
                              type="button"
                              onClick={() => requestChapterChange(item.chapter_id)}
                              className={cn(
                                'h-auto gap-1.5 rounded-full px-2.5 py-1 text-2xs font-medium text-primary-strong tabular-nums hover:not-disabled:text-primary-strong max-md:min-h-9 pointer-coarse:min-h-9',
                                selectedChapterId === item.chapter_id
                                  ? 'border-primary bg-primary/15 hover:not-disabled:bg-primary/15'
                                  : 'border-primary/25 bg-card hover:not-disabled:bg-primary-soft',
                              )}
                            >
                              <Spinner aria-hidden="true" className="size-3" />
                              <span
                                className="max-w-35 truncate"
                              >
                                {item.title}
                              </span>
                              <span className="max-w-44 truncate opacity-80">
                                {item.phase === 'illustration'
                                  ? '配图中'
                                  : item.subProgress
                                    ? item.subProgress
                                    : item.chars > 0
                                      ? `${item.chars.toLocaleString()} 字`
                                      : '准备中'}
                              </span>
                            </Button>
                          </Tooltip>
                        ))}
                      </div>
                    )}
                  </Alert>
                )}

                {/* 一体化章节文档精修卡片 */}
                <Card className="gap-0 overflow-hidden py-0 md:py-0">
                  {/* 1. 顶部清爽章节标题栏：仅放核心主操作（AI 撰写本章 + 保存修改） */}
                  <div
                    className="flex flex-wrap justify-between items-center gap-2.5 border-b border-b-border px-3.5 py-3 md:gap-3 md:px-5 md:py-4"
                  >
                    <div className="min-w-0 flex-[1_1_100%] md:flex-[1_1_280px]">
                      <div className="flex flex-wrap items-center gap-2">
                        {!chapterSidebarVisible && (
                          <div
                            className="flex w-full flex-wrap items-center gap-2 md:w-auto"
                          >
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() =>
                                isMobile
                                  ? setMobileChapterDrawerOpen(true)
                                  : setChapterSidebarCollapsed(false)
                              }
                              className="shrink-0 h-7 px-2.5 py-0 text-xs"
                            >
                              <ListTree />
                              <span>展开目录 ({completedChaptersCount}/{chapters.length})</span>
                            </Button>
                            <Select value={selectedChapterId} onValueChange={requestChapterChange}>
                              <SelectTrigger
                                size="sm"
                                aria-label="快速切换章节"
                                className="w-full max-md:min-w-0 max-md:flex-[1_1_150px] md:w-auto md:max-w-60"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent className="max-w-[min(28rem,calc(100vw-1.5rem))]">
                                {chapters.map((ch, idx) => (
                                  <SelectItem key={ch.id} value={ch.id}>
                                    {idx + 1}. {ch.title} {isChapterCompleted(ch.status) ? '✓' : ''}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                        {/* 侧栏收起后由快速切换下拉框显示章节标题，不再重复 h3；单小节模式下显示面包屑导航 */}
                        {activeSubsection ? (
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() => requestSubsectionSelect(selectedChapterId, null)}
                              className="h-6.5 px-2 text-xs text-primary hover:text-primary-strong"
                            >
                              <ArrowLeft className="size-3.5" />
                              <span>查看完整大章</span>
                            </Button>
                            <span className="text-xs text-muted-foreground">/</span>
                            <span className="text-xs font-medium text-muted-foreground">
                              {selectedChapter?.title}
                            </span>
                            {activeSubsection.parent_title && (
                              <>
                                <ChevronRight className="size-3 text-muted-foreground" />
                                <span className="text-xs font-medium text-muted-foreground">
                                  {activeSubsection.parent_title}
                                </span>
                              </>
                            )}
                            <ChevronRight className="size-3 text-muted-foreground" />
                            <h3 className="m-0 text-base leading-snug font-bold text-foreground">
                              {activeSubsection.title}
                            </h3>
                            <Badge variant="primary" className="text-2xs">
                              单小节聚焦
                            </Badge>
                          </div>
                        ) : chapterSidebarVisible ? (
                          <h3
                            className="m-0 text-lg leading-snug font-bold text-foreground"
                          >
                            {selectedChapter ? selectedChapter.title : '请选择章节'}
                          </h3>
                        ) : null}
                        {!activeSubsection && validTargetSubNodeIds.length > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-primary-border bg-primary-soft py-0.5 pr-1 pl-2 text-2xs leading-tight font-medium text-primary-strong tabular-nums">
                            <span>已选 {validTargetSubNodeIds.length} 个小节</span>
                            <button
                              type="button"
                              onClick={() => setSelectedTargetSubNodeIds([])}
                              disabled={isCurrentChapterStreaming}
                              aria-label="清空已选小节"
                              title="清空已选小节"
                              className="inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-primary transition-colors hover:bg-primary/15 hover:text-primary-strong disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              <X className="size-3" />
                            </button>
                          </span>
                        )}
                        {/* 章节状态在侧栏已显示，仅在侧栏不可见时于标题栏回显 */}
                        {!activeSubsection && selectedChapter && !chapterSidebarVisible && (
                          <Badge
                            variant={isChapterCompleted(selectedChapter.status) ? 'success' : selectedChapter.status === 'partial' ? 'warning' : 'neutral'}
                            className="tabular-nums"
                          >
                            {isChapterCompleted(selectedChapter.status)
                              ? `已生成 · ${(selectedChapter.word_count || 0).toLocaleString()} 字`
                              : selectedChapter.status === 'partial'
                              ? `未完成草稿 · ${(selectedChapter.word_count || 0).toLocaleString()} 字`
                              : '待生成'}
                          </Badge>
                        )}
                        {!isSelectedChapterStreaming && (() => {
                          const inspectedText = activeSubsection ? subsectionContent : streamContent;
                          const pendingCount = (inspectedText.match(/【待补[^】]*】/g) || []).length;
                          if (pendingCount === 0) return null;
                          return (
                            <Tooltip content="当前正文含未填写的【待补】占位项，点击切换至编辑并直接定位">
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => {
                                  setManualEditMode(true);
                                  setTimeout(() => {
                                    const el = manualEditorRef.current;
                                    if (!el) return;
                                    el.focus();
                                    const m = el.value.match(/【待补[^】]*】/);
                                    if (m && typeof m.index === 'number') {
                                      el.setSelectionRange(m.index, m.index + m[0].length);
                                    }
                                  }, 30);
                                }}
                                className="h-5.5 rounded-full bg-warning-soft font-medium text-warning-strong tabular-nums md:px-2 hover:not-disabled:bg-warning-border/60 hover:not-disabled:text-warning-strong"
                              >
                                <AlertTriangle className="size-3" /> 待补 {pendingCount} 处（点击定位）
                              </Button>
                            </Tooltip>
                          );
                        })()}
                        {(activeSubsection ? subsectionDirty : contentDirty) && !isCurrentChapterStreaming && (
                          <Badge variant="warning">有未保存修改</Badge>
                        )}
                        {isSelectedChapterStreaming && (
                          <Badge
                            variant="primary"
                            className="max-w-full tabular-nums"
                          >
                            <Spinner aria-hidden="true" className="size-3" />
                            <span className="truncate">
                              {selectedChapterTaskProgressMsg
                                ? `${selectedChapterTaskProgressMsg}（${streamContent.length.toLocaleString()} 字）`
                                : `生成中（${streamContent.length.toLocaleString()} 字）`}
                            </span>
                          </Badge>
                        )}
                        {!isSelectedChapterStreaming && isSelectedChapterBatchGenerating && !chapterSidebarVisible && (
                          <Badge
                            variant="primary"
                            className="tabular-nums"
                          >
                            <Spinner aria-hidden="true" className="size-3" />
                            {(selectedBatchActiveChapter?.chars || 0) > 0
                              ? `生成中（${selectedBatchActiveChapter!.chars.toLocaleString()} 字）`
                              : '生成中...'}
                          </Badge>
                        )}
                        {!isSelectedChapterStreaming &&
                          !isSelectedChapterBatchGenerating &&
                          isSelectedChapterBatchIllustrating && (
                            <Badge variant="primary">
                              <Spinner aria-hidden="true" className="size-3" />
                              后台配图生成中...
                            </Badge>
                          )}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {activeSubsection ? (
                        <>
                          {!subsectionGenerating &&
                            !isCurrentChapterStreaming &&
                            (subsectionContent || manualEditMode || subsectionDirty) && (
                              <Button
                                variant={subsectionDirty ? 'soft' : 'secondary'}
                                size="sm"
                                type="button"
                                onClick={() => void handleSaveSubsection()}
                                disabled={subsectionSaving || !selectedChapterId}
                              >
                                {subsectionSaving ? (
                                  <Spinner aria-hidden="true" className="size-3.5" />
                                ) : (
                                  <Save />
                                )}
                                {subsectionSaving ? '保存中...' : '保存修改'}
                              </Button>
                            )}

                          {isSelectedChapterStreaming ? (
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              onClick={() => void handleStopChapterStream(selectedChapterId)}
                            >
                              <Square /> 停止生成
                            </Button>
                          ) : isSelectedChapterBatchGenerating ? (
                            <Button variant="secondary" size="sm" type="button" disabled>
                              <Spinner aria-hidden="true" className="size-3" /> 后台生成中
                            </Button>
                          ) : (() => {
                            const hasExistingSubContent = Boolean(subsectionContent.trim());
                            const subTopAction = resolveChapterTopGenerateAction({
                              hasExistingContent: hasExistingSubContent,
                              revisionInstruction: subsectionRevisionInstruction,
                            });
                            const subButtonLabel =
                              hasExistingSubContent
                                ? '重新生成本小节'
                                : 'AI 撰写本小节';
                            const subTooltipContent =
                              subTopAction === 'rewrite_with_instruction'
                                ? '已检测到您输入的修改要求，将保留当前小节正文并按要求改写，完成后展示新旧对比（同章其他小节原样保留）。'
                                : subTopAction === 'confirm_overwrite_fresh'
                                  ? '当前小节已有正文，留空重新生成将弹出二次确认，完成后可查看新旧对比或一键回退；若需按要求改写，请先打开「重新生成」面板填写要求。'
                                  : '结合招标要点与补充素材单独生成本小节正文，同章其余小节原样保留。';
                            return (
                              <Tooltip title={subButtonLabel} content={subTooltipContent}>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  disabled={
                                    subsectionGenerating ||
                                    isCurrentChapterStreaming ||
                                    batchRunning ||
                                    !selectedChapterId
                                  }
                                  onClick={() => {
                                    if (subTopAction === 'rewrite_with_instruction') {
                                      void handleGenerateSubsection({
                                        revisionInstruction: subsectionRevisionInstruction.trim(),
                                      });
                                    } else if (subTopAction === 'confirm_overwrite_fresh') {
                                      openConfirmDialog(
                                        {
                                          type: 'regenerate_subsection_fresh',
                                          chapterId: selectedChapterId,
                                          subNodeId: activeSubsection.sub_node_id,
                                        },
                                        '当前小节已有正文，直接从零重新生成将覆盖现有内容（完成后可对比原稿或一键回退）。若需在现有正文基础上调整，请打开「重新生成」面板输入要求。',
                                      );
                                    } else {
                                      void handleGenerateSubsection({
                                        revisionInstruction: subsectionRevisionInstruction.trim(),
                                      });
                                    }
                                  }}
                                >
                                  {subsectionGenerating ? (
                                    <Spinner aria-hidden="true" className="size-3.5" />
                                  ) : subTopAction === 'rewrite_with_instruction' ? (
                                    <RefreshCw />
                                  ) : (
                                    <Sparkles />
                                  )}
                                  {subsectionGenerating ? '生成中...' : subButtonLabel}
                                </Button>
                              </Tooltip>
                            );
                          })()}
                        </>
                      ) : (
                        <>
                          {!isCurrentChapterStreaming && (streamContent || manualEditMode || contentDirty) && (
                            <Button
                              variant={contentDirty ? 'soft' : 'secondary'}
                              size="sm"
                              type="button"
                              onClick={() => void handleSaveChapterContent()}
                              disabled={chapterSaving || !selectedChapterId}
                            >
                              {chapterSaving ? (
                                <Spinner aria-hidden="true" className="size-3.5" />
                              ) : (
                                <Save />
                              )}
                              {chapterSaving ? '保存中...' : '保存修改'}
                            </Button>
                          )}

                          {isSelectedChapterStreaming ? (
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              onClick={() => void handleStopChapterStream(selectedChapterId)}
                            >
                              <Square /> 停止生成
                            </Button>
                          ) : isSelectedChapterBatchGenerating ? (
                            <Button variant="secondary" size="sm" type="button" disabled>
                              <Spinner aria-hidden="true" className="size-3" /> 后台生成中
                            </Button>
                          ) : (() => {
                            const hasExistingContent = Boolean(streamContent.trim());
                            const hasTargetSubs = validTargetSubNodeIds.length > 0;
                            const hasSelectedSubContent =
                              hasTargetSubs &&
                              validTargetSubNodeIds.some(
                                (id) =>
                                  selectedChapterSubsections.find((s) => s.sub_node_id === id)
                                    ?.has_content,
                              );
                            const topAction = resolveChapterTopGenerateAction({
                              hasExistingContent,
                              revisionInstruction,
                            });
                            const buttonLabel = hasTargetSubs
                              ? hasSelectedSubContent
                                ? `重新生成已选 (${validTargetSubNodeIds.length})`
                                : `AI 生成已选 (${validTargetSubNodeIds.length})`
                              : hasExistingContent
                                ? '重新生成本章'
                                : 'AI 撰写本章';
                            const tooltipContent = hasTargetSubs
                              ? `仅定向${hasSelectedSubContent ? '重新生成' : '生成'}左侧勾选的 ${validTargetSubNodeIds.length} 个小节，同章其他小节逐字原样保留，完成后可对比原稿。`
                              : topAction === 'rewrite_with_instruction'
                                ? '已检测到您输入的修改要求，将保留当前正文并按要求改写，完成后自动展示新旧对比并支持一键回退原稿。'
                                : topAction === 'confirm_overwrite_fresh'
                                  ? '当前章节已有正文，留空重新生成将弹出二次确认，完成后可查看新旧对比或一键回退；若需按要求改写，请先打开「重新生成」面板输入要求。'
                                  : '结合招标要点与补充素材生成本章正文。';
                            return (
                              <Tooltip title={buttonLabel} content={tooltipContent}>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  disabled={batchRunning || !selectedChapterId}
                                  onClick={() => {
                                    if (hasTargetSubs) {
                                      void handleStreamGenerate(selectedChapterId, {
                                        revisionInstruction: revisionInstruction.trim() || undefined,
                                        useExistingContent: hasExistingContent,
                                        targetSubNodeIds: validTargetSubNodeIds,
                                      });
                                    } else if (topAction === 'rewrite_with_instruction') {
                                      void handleStreamGenerate(selectedChapterId, {
                                        revisionInstruction: revisionInstruction.trim(),
                                        useExistingContent: true,
                                      });
                                    } else if (topAction === 'confirm_overwrite_fresh') {
                                      openConfirmDialog(
                                        { type: 'regenerate_chapter_fresh', chapterId: selectedChapterId },
                                        '当前章节已有正文，直接从零重新生成将覆盖现有内容（完成后可对比原稿或一键回退）。若需在现有正文基础上按要求调整，请打开「重新生成」面板输入要求。',
                                      );
                                    } else {
                                      void handleStreamGenerate(selectedChapterId, {
                                        revisionInstruction: revisionInstruction.trim() || undefined,
                                        useExistingContent: false,
                                      });
                                    }
                                  }}
                                >
                                  {(hasTargetSubs && (Boolean(revisionInstruction.trim()) || hasSelectedSubContent)) ||
                                  (!hasTargetSubs && hasExistingContent) ? (
                                    <RefreshCw />
                                  ) : (
                                    <Sparkles />
                                  )}
                                  {buttonLabel}
                                </Button>
                              </Tooltip>
                            );
                          })()}
                        </>
                      )}
                    </div>
                  </div>

                  {/* 2. 二级任务工具条：渐进式披露辅助能力 + 右侧预览/编辑视图切换 */}
                  <div
                    className="flex flex-wrap justify-between items-center gap-1 border-b border-b-border bg-muted/50 px-3 py-0 md:gap-3 md:px-5"
                  >
                    <div
                      className="flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden no-scrollbar [&>*]:shrink-0"
                    >
                      <Tooltip
                        title="本章得分点"
                        content="查看本章关联的招标评分细则与 ★/▲ 实质性要求。"
                      >
                        <Button
                          variant="ghost"
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) => (prev === 'hints' ? 'none' : 'hints'))
                          }
                          aria-expanded={activeToolDrawer === 'hints'}
                          className={TOOL_TOGGLE_CLASS}
                        >
                          <Info className="size-3.5" />
                          <span>本章得分点</span>
                          {hasChapterHints && (
                            <TabsCount
                              className={cn(activeToolDrawer === 'hints' ? 'bg-primary-soft text-primary' : mandatoryHintsCount > 0 && 'bg-warning-soft text-warning-strong')}
                            >
                              {scoringHintsCount + mandatoryHintsCount}
                            </TabsCount>
                          )}
                        </Button>
                      </Tooltip>

                      <Tooltip
                        title="重新生成"
                        content={
                          activeSubsection
                            ? '展开后留空直接重新生成本小节，或输入要求（扩写/润色/精简/量化等）按要求改写，完成后自动对比原稿。'
                            : '展开后留空直接重新生成本章，或输入要求（扩写/润色/精简/量化等）、勾选小节/框选段落改写，并管理本章补充素材，完成后自动展示新旧对比。'
                        }
                      >
                        <Button
                          variant="ghost"
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) =>
                              prev === 'revision' ? 'none' : 'revision',
                            )
                          }
                          aria-expanded={activeToolDrawer === 'revision'}
                          className={TOOL_TOGGLE_CLASS}
                        >
                          <RefreshCw className="size-3.5" />
                          <span>重新生成</span>
                          {(expandPreview || rewriteDiff) && (
                            <TabsCount className="bg-primary-soft text-primary">
                              新旧对比
                            </TabsCount>
                          )}
                          {supplementDirty ? (
                            <TabsCount className="bg-warning-soft text-warning-strong">
                              素材未保存
                            </TabsCount>
                          ) : chapterSupplement.trim().length > 0 ? (
                            <TabsCount className="bg-success-soft text-success-strong">
                              含素材
                            </TabsCount>
                          ) : null}
                          {revisionHistory.length > 0 && (
                            <TabsCount
                              className={cn(activeToolDrawer === 'revision' ? 'bg-primary-soft text-primary' : 'bg-violet-soft text-violet')}
                            >
                              {revisionHistory.length}
                            </TabsCount>
                          )}
                          {!activeSubsection && validTargetSubNodeIds.length > 0 && (
                            <TabsCount className="bg-primary-soft text-primary">
                              {validTargetSubNodeIds.length}节
                            </TabsCount>
                          )}
                          {((activeSubsection ? subsectionRevisionInstruction : revisionInstruction).trim() ||
                            (!activeSubsection && validTargetSubNodeIds.length > 0)) && (
                            <span
                              className="size-1.5 rounded-full bg-primary"
                              aria-hidden="true"
                            />
                          )}
                        </Button>
                      </Tooltip>

                      <Tooltip
                        title="章节配图"
                        content="生成或更换本章示意图，直接显示在正文插图位置并随 Word/PDF 自动导出。"
                      >
                        <Button
                          variant="ghost"
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) =>
                              prev === 'illustration' ? 'none' : 'illustration',
                            )
                          }
                          aria-expanded={activeToolDrawer === 'illustration'}
                          className={TOOL_TOGGLE_CLASS}
                        >
                          <ImageIcon className="size-3.5" />
                          <span>章节配图</span>
                        </Button>
                      </Tooltip>

                      {chapterVersions.length > 0 && !isCurrentChapterStreaming && (
                        <Tooltip
                          title="历史版本"
                          content="保留最近 5 版旧稿快照，支持查看全文与一键回退。"
                        >
                          <Button
                            variant="ghost"
                            type="button"
                            onClick={() =>
                              setActiveToolDrawer((prev) =>
                                prev === 'versions' ? 'none' : 'versions',
                              )
                            }
                            aria-expanded={activeToolDrawer === 'versions'}
                            className={TOOL_TOGGLE_CLASS}
                          >
                            <History className="size-3.5" />
                            <span>历史版本</span>
                            <TabsCount className={cn(activeToolDrawer === 'versions' && 'bg-primary-soft text-primary')}>
                              {chapterVersions.length}
                            </TabsCount>
                          </Button>
                        </Tooltip>
                      )}
                    </div>

                    {!isCurrentChapterStreaming &&
                      (activeSubsection
                        ? Boolean(subsectionContent || manualEditMode || subsectionDirty)
                        : Boolean(streamContent || manualEditMode || contentDirty)) && (
                      <div
                        className="flex w-full flex-wrap items-center justify-between gap-2 px-0 py-1.5 max-md:border-t max-md:border-t-border md:w-auto md:justify-start"
                      >
                        <ToggleGroup
                          type="single"
                          variant="segmented"
                          size="sm"
                          rovingFocus={false}
                          aria-label="正文视图"
                          value={manualEditMode ? 'edit' : 'preview'}
                          onValueChange={(next) => {
                            // 再次点击已选中项时 Radix 给出空值，按当前项处理（编辑态下再次点击“编辑”仍会聚焦编辑器）
                            const mode = next || (manualEditMode ? 'edit' : 'preview');
                            if (mode === 'edit') {
                              setManualEditMode(true);
                              setTimeout(() => manualEditorRef.current?.focus(), 0);
                            } else {
                              setManualEditMode(false);
                              setEditorSelectionLength(0);
                            }
                          }}
                        >
                          <ToggleGroupItem value="preview">
                            <Eye className="size-3" /> 预览
                          </ToggleGroupItem>
                          <ToggleGroupItem value="edit">
                            <Edit3 className="size-3" /> 编辑
                          </ToggleGroupItem>
                        </ToggleGroup>

                        {(activeSubsection ? subsectionContent : streamContent) && (
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => void handleCopyContent()}
                            className={cn('h-7', contentCopied && 'text-success-strong hover:not-disabled:text-success-strong')}
                          >
                            {contentCopied ? <CheckCircle2 /> : <Copy />}
                            {contentCopied ? '已复制' : '复制'}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 3. 按需展开的可折叠抽屉区（同一时刻最多展开一个，杜绝表单堆叠压迫感） */}
                  {activeToolDrawer === 'hints' && (
                    <div
                      className="border-b border-b-border bg-muted/50 px-3.5 py-3 md:px-5 md:py-4"
                    >
                      <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
                        <div className="flex min-w-0 flex-[1_1_200px] items-center gap-2">
                          <span className="text-sm font-semibold text-foreground">
                            本章得分点
                          </span>
                        </div>
                        <div className="flex max-w-full flex-wrap items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => navigateWithUnsavedGuard('/interpret')}
                          >
                            查看全部实质性要求 <ArrowRight />
                          </Button>
                          <Tooltip content="收起面板">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              type="button"
                              onClick={() => setActiveToolDrawer('none')}
                              aria-label="收起本章得分点"
                            >
                              <X />
                            </Button>
                          </Tooltip>
                        </div>
                      </div>

                      {hasChapterHints ? (
                        <div className="flex flex-col gap-3">
                          {scoringHintsCount > 0 && (
                            <div>
                              <div
                                className="mb-1.5 text-xs font-semibold text-muted-foreground"
                              >
                                关联评分得分点（{scoringHintsCount} 项）
                              </div>
                              <div className="flex flex-col gap-1.5">
                                {chapterHints?.scoring_points?.map((sp, idx) => (
                                  <div
                                    className="rounded-md border bg-card px-3 py-2.5 text-xs leading-normal"
                                    key={`${sp.item}-${idx}`}
                                  >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {sp.category && (
                                        <Badge variant="neutral">{sp.category}</Badge>
                                      )}
                                      <span className="font-semibold text-foreground">
                                        {sp.item}
                                      </span>
                                      {sp.score !== undefined && (
                                        <Badge
                                          variant="primary"
                                          className="tabular-nums"
                                        >
                                          {sp.score}分
                                        </Badge>
                                      )}
                                      {sp.clause_no && (
                                        <span className="text-xs text-muted-foreground">
                                          {sp.clause_no}
                                        </span>
                                      )}
                                    </div>
                                    {sp.full_score_criteria && (
                                      <div className="mt-1 text-muted-foreground">
                                        满分标准：{sp.full_score_criteria}
                                      </div>
                                    )}
                                    {sp.evidence_or_focus && (
                                      <div
                                        className="mt-1 text-xs text-success-strong"
                                      >
                                        得分抓手：{sp.evidence_or_focus}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {mandatoryHintsCount > 0 && (
                            <div>
                              <div
                                className="mb-1.5 text-xs font-semibold text-destructive"
                              >
                                关联 ★/▲ 实质性技术参数（{mandatoryHintsCount} 项）
                              </div>
                              <div className="flex flex-col gap-1.5">
                                {chapterHints?.mandatory_params?.map((mp, idx) => {
                                  const isStar = mp.marker === '★' || mp.requirement.startsWith('★');
                                  return (
                                    <div
                                      className={cn(
                                        'rounded-md border border-l-3 bg-card px-3 py-2.5 text-xs leading-normal',
                                        isStar ? 'border-l-destructive' : 'border-l-warning',
                                      )}
                                      key={`mp-${idx}`}
                                    >
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <Badge
                                          variant={isStar ? 'danger' : 'warning'}
                                        >
                                          {mp.marker || (isStar ? '★' : '▲')}
                                        </Badge>
                                        {mp.module && (
                                          <span
                                            className="text-xs font-medium text-primary"
                                          >
                                            [{mp.module}]
                                          </span>
                                        )}
                                        {mp.clause_no && (
                                          <span className="text-xs text-muted-foreground">
                                            {mp.clause_no}
                                          </span>
                                        )}
                                      </div>
                                      <div className="mt-1 text-foreground">
                                        {mp.requirement}
                                      </div>
                                      {mp.evidence_required && (
                                        <div
                                          className="mt-1 text-xs text-warning-strong"
                                        >
                                          须提供佐证：{mp.evidence_required}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <Alert variant="info">
                          <Info />
                          <AlertDescription>本章暂无单独映射要点，撰写时将参考项目整体招标要求。</AlertDescription>
                        </Alert>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'revision' && (() => {
                    const isSubMode = Boolean(activeSubsection);
                    const activeRevText = isSubMode ? subsectionRevisionInstruction : revisionInstruction;
                    const setActiveRevText = isSubMode
                      ? setSubsectionRevisionInstruction
                      : setRevisionInstruction;
                    const activeHasContent = isSubMode
                      ? Boolean(subsectionContent.trim())
                      : Boolean(streamContent.trim());
                    const activeDirty = isSubMode ? subsectionDirty : contentDirty;
                    const isRevBusy =
                      isCurrentChapterStreaming || (isSubMode && subsectionGenerating) || expandLoading;
                    const hasTargetSubs = !isSubMode && validTargetSubNodeIds.length > 0;
                    const hasSelectedSubContent =
                      hasTargetSubs &&
                      validTargetSubNodeIds.some(
                        (id) =>
                          selectedChapterSubsections.find((s) => s.sub_node_id === id)?.has_content,
                      );
                    const hasEditorSelection =
                      !isSubMode &&
                      manualEditMode &&
                      editorSelectionLength > 0 &&
                      Boolean(streamContent.trim());
                    const submitButtonLabel = hasEditorSelection
                      ? expandLoading
                        ? '改写中...'
                        : '改写选中段落'
                      : hasTargetSubs
                        ? hasSelectedSubContent
                          ? `重新生成已选 (${validTargetSubNodeIds.length})`
                          : `AI 生成已选 (${validTargetSubNodeIds.length})`
                        : activeHasContent
                          ? '重新生成'
                          : 'AI 撰写';

                    const supplementCharCount = chapterSupplement.trim().length;

                    return (
                      <div
                        className="flex flex-col gap-3 border-b border-b-border bg-muted/50 px-3.5 py-3 md:px-5 md:py-4"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <RefreshCw className="size-4 text-primary" />
                            <span className="text-sm font-semibold text-foreground">
                              {isSubMode ? '重新生成本小节' : '重新生成'}
                            </span>
                            {hasTargetSubs && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-primary-border bg-primary-soft py-0.5 pr-1 pl-2 text-2xs leading-tight font-medium text-primary-strong tabular-nums">
                                <span>已选 {validTargetSubNodeIds.length} 个小节</span>
                                <button
                                  type="button"
                                  onClick={() => setSelectedTargetSubNodeIds([])}
                                  disabled={isRevBusy}
                                  aria-label="清空已选小节"
                                  title="清空已选小节"
                                  className="inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-primary transition-colors hover:bg-primary/15 hover:text-primary-strong disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <X className="size-3" />
                                </button>
                              </span>
                            )}
                            {hasEditorSelection && (
                              <Badge variant="primary" size="sm" className="tabular-nums">
                                已框选 {editorSelectionLength.toLocaleString()} 字（仅改写选区）
                              </Badge>
                            )}
                            {isSubMode && (
                              <span className="text-2xs text-muted-foreground">
                                仅更新当前小节，同章其他小节保持不变，完成后可对比原稿
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {activeRevText.trim() && (
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                onClick={() => setActiveRevText('')}
                                disabled={isRevBusy}
                              >
                                清空
                              </Button>
                            )}
                            <Tooltip
                              content={
                                hasEditorSelection
                                  ? '仅改写「编辑」模式下框选的段落，完成后先展示新旧对比，确认后才替换正文'
                                  : hasTargetSubs
                                    ? `仅定向重新生成左侧勾选的 ${validTargetSubNodeIds.length} 个小节，同章其他小节逐字原样保留，完成后自动展示新旧对比`
                                    : activeRevText.trim()
                                      ? activeHasContent
                                        ? '基于当前正文按要求重新生成，完成后自动展示新旧对比并支持一键回退原稿'
                                        : '按输入要求生成本章正文'
                                      : activeHasContent
                                        ? '留空将弹出二次确认后从零重新生成本章，完成后同样展示新旧对比并支持一键回退原稿'
                                        : '结合招标要点与补充素材生成本章正文'
                              }
                            >
                              <Button
                                variant="primary"
                                size="sm"
                                type="button"
                                disabled={isRevBusy || batchRunning || !selectedChapterId}
                                onClick={() => {
                                  const trimmed = activeRevText.trim();
                                  if (hasEditorSelection) {
                                    void handleRunChapterExpand('rewrite', trimmed);
                                    return;
                                  }
                                  if (isSubMode && activeSubsection) {
                                    if (activeHasContent && !trimmed) {
                                      openConfirmDialog(
                                        {
                                          type: 'regenerate_subsection_fresh',
                                          chapterId: selectedChapterId,
                                          subNodeId: activeSubsection.sub_node_id,
                                        },
                                        '当前小节已有正文，直接从零重新生成将覆盖现有内容（完成后可对比原稿或一键回退）。若需在现有正文基础上调整，请先填写修改要求。',
                                      );
                                    } else {
                                      void handleGenerateSubsection({
                                        revisionInstruction: trimmed,
                                      });
                                    }
                                    return;
                                  }
                                  if (hasTargetSubs) {
                                    void handleStreamGenerate(selectedChapterId, {
                                      revisionInstruction: trimmed || undefined,
                                      useExistingContent: Boolean(streamContent.trim()),
                                      targetSubNodeIds: validTargetSubNodeIds,
                                    });
                                    return;
                                  }
                                  if (activeHasContent && !trimmed) {
                                    openConfirmDialog(
                                      { type: 'regenerate_chapter_fresh', chapterId: selectedChapterId },
                                      '当前章节已有正文，直接从零重新生成将覆盖现有内容（完成后可对比原稿或一键回退）。若需在现有正文基础上调整，请先输入修改要求或点选快捷建议。',
                                    );
                                    return;
                                  }
                                  void handleStreamGenerate(selectedChapterId, {
                                    revisionInstruction: trimmed || undefined,
                                    useExistingContent: Boolean(trimmed && streamContent.trim()),
                                  });
                                }}
                              >
                                {expandLoading || (isSubMode && subsectionGenerating) ? (
                                  <Spinner aria-hidden="true" className="size-3" />
                                ) : !activeHasContent && !hasSelectedSubContent ? (
                                  <Sparkles />
                                ) : (
                                  <RefreshCw />
                                )}
                                {submitButtonLabel}
                              </Button>
                            </Tooltip>
                            <Tooltip content="收起面板">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                type="button"
                                onClick={() => setActiveToolDrawer('none')}
                                aria-label="收起重新生成面板"
                              >
                                <X />
                              </Button>
                            </Tooltip>
                          </div>
                        </div>

                        {/* 统一快捷要求胶囊（融合扩写充实 / 专业润色 / 精简去水 / 量化指标与标书高分要点，支持自由组合） */}
                        <div className="flex flex-wrap gap-1.5">
                          {QUICK_REVISION_CHIPS.map((chip) => (
                            <Button
                              key={chip.label}
                              variant="chip"
                              size="sm"
                              type="button"
                              disabled={isRevBusy}
                              onClick={() => handleAppendRevisionChip(chip.text)}
                            >
                              <Plus className="size-3" />
                              <span>{chip.label}</span>
                            </Button>
                          ))}
                        </div>

                        <Textarea
                          rows={2}
                          value={activeRevText}
                          disabled={isRevBusy}
                          onChange={(e) => setActiveRevText(e.target.value)}
                          placeholder={
                            isSubMode
                              ? '选填：留空直接重新生成本小节；填写则按要求改写（如“参考技术规范书第 5-10 页补充高可用切换流程与 SLA 指标”），完成后自动展示新旧对比...'
                              : '选填：留空直接重新生成本章；填写则保留原稿按要求改写（可点选上方扩写/润色/精简/量化胶囊、在左侧勾选小节，或在「编辑」模式框选段落局部改写，完成后自动展示新旧对比）...'
                          }
                          className="min-h-17"
                        />

                        {activeDirty && activeHasContent && (
                          <div className="flex items-center gap-1.5 text-2xs text-warning-strong">
                            <Info className="size-3 shrink-0" />
                            <span>有未保存编辑，重新生成前将自动备份原稿并在完成后提供对比与一键回退。</span>
                          </div>
                        )}

                        {/* ② 内嵌折叠式「本章补充素材（自有产品/团队/业绩资料）」 */}
                        <Collapsible
                          open={supplementCollapsibleOpen}
                          onOpenChange={setSupplementCollapsibleOpen}
                          className="rounded-md border bg-card px-3 py-2"
                        >
                          <CollapsibleTrigger asChild>
                            <Button
                              variant="ghost"
                              type="button"
                              className="h-auto max-md:min-h-9 pointer-coarse:min-h-9 w-full justify-between gap-2 p-0 text-left text-xs font-semibold whitespace-normal text-foreground hover:not-disabled:bg-transparent [&[data-state=open]>span>svg:first-child]:rotate-90"
                            >
                              <span className="inline-flex min-w-0 items-center gap-1.5">
                                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform" />
                                <FileText className="size-3.5 shrink-0 text-primary" />
                                <span>本章补充素材</span>
                                <span className="hidden font-normal text-muted-foreground sm:inline">
                                  （自有产品/团队/业绩资料）
                                </span>
                              </span>
                              <span className="inline-flex shrink-0 items-center gap-1.5">
                                {supplementCharCount > 0 && (
                                  <Badge variant="success" size="sm" className="tabular-nums">
                                    已填 {supplementCharCount.toLocaleString()} 字
                                  </Badge>
                                )}
                                {supplementDirty && (
                                  <Badge variant="warning" size="sm">
                                    未保存
                                  </Badge>
                                )}
                              </span>
                            </Button>
                          </CollapsibleTrigger>

                          <CollapsibleContent className="mt-2.5 flex flex-col gap-2 border-t border-t-border pt-2.5">
                            <Textarea
                              rows={3}
                              value={chapterSupplement}
                              disabled={isCurrentChapterStreaming}
                              onChange={(e) => {
                                setChapterSupplement(e.target.value);
                                setSupplementDirty(true);
                              }}
                              placeholder="输入产品型号、团队配置、业绩案例、承诺指标等自有素材，也可直接说明需参考某招标文件第几页到第几页的内容..."
                            />
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-2xs text-muted-foreground">
                                即使不单点保存，点击上方生成或重写也会自动携带当前填写的补充素材。
                              </span>
                              <Button
                                variant={supplementDirty ? 'primary' : 'secondary'}
                                size="sm"
                                type="button"
                                onClick={() => void handleSaveSupplement()}
                                disabled={supplementSaving || isCurrentChapterStreaming || !selectedChapterId}
                                className="h-7 px-2.5 text-xs"
                              >
                                {supplementSaving ? (
                                  <Spinner aria-hidden="true" className="size-3" />
                                ) : (
                                  <Save />
                                )}
                                保存素材
                              </Button>
                            </div>
                          </CollapsibleContent>
                        </Collapsible>

                        {/* ③ 内嵌折叠式「历史修改建议」 */}
                        {revisionHistory.length > 0 ? (
                          <Collapsible className="rounded-md border bg-card px-3 py-2">
                            <CollapsibleTrigger asChild>
                              <Button
                                variant="ghost"
                                type="button"
                                className="h-auto max-md:min-h-9 pointer-coarse:min-h-9 w-full justify-start gap-1.5 p-0 text-left text-xs font-semibold whitespace-normal text-foreground hover:not-disabled:bg-transparent [&[data-state=open]>svg:first-child]:rotate-90"
                              >
                                <ChevronRight className="size-3.5 text-muted-foreground transition-transform" />
                                <History className="size-3.5 text-violet" />
                                <span>
                                  历史修改建议
                                  {applyRevisionHistory ? '' : '（已暂停携带）'}
                                </span>
                              </Button>
                            </CollapsibleTrigger>

                            <CollapsibleContent
                              className="mt-2.5 flex flex-col gap-2 border-t border-t-border pt-2"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2.5">
                                <Tooltip content="勾选后，AI 在落实本轮新建议时将持续遵守下方所有历史修改约束（仅与本轮直接冲突处以最新建议为准）">
                                  <Label
                                    className={cn('gap-1.5 text-xs font-normal', isRevBusy ? 'cursor-not-allowed' : 'cursor-pointer')}
                                  >
                                    <Checkbox
                                      checked={applyRevisionHistory}
                                      disabled={isRevBusy}
                                      onCheckedChange={(checked) => setApplyRevisionHistory(checked === true)}
                                    />
                                    携带历史建议约束
                                  </Label>
                                </Tooltip>

                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  disabled={isRevBusy || revisionBusy}
                                  onClick={() =>
                                    openConfirmDialog(
                                      { type: 'clear_suggestions' },
                                      `将删除本章 ${revisionHistory.length} 条历史修改建议，删除后无法恢复。\n\n确定要清空吗？`,
                                    )
                                  }
                                  className="h-6 px-2 py-0 text-2xs text-destructive hover:not-disabled:text-destructive"
                                >
                                  <Trash2 />
                                  清空全部
                                </Button>
                              </div>

                              <div
                                className={cn('flex max-h-39 flex-col gap-1.5 overflow-y-auto transition-opacity duration-150', applyRevisionHistory ? 'opacity-100' : 'opacity-55')}
                              >
                                {revisionHistory.map((rev, idx) => (
                                  <div
                                    className="flex items-start justify-between gap-2 rounded-sm border bg-muted/50 px-2.5 py-1.5"
                                    key={rev.id}
                                  >
                                    <Tooltip
                                      display="block"
                                      wrapperClassName="min-w-0 flex-1"
                                      content={
                                        <span className="whitespace-pre-line">
                                          {`${rev.instruction}${
                                            rev.created_at ? `\n记录时间：${formatSnapshotTime(rev.created_at)}` : ''
                                          }\n（点击可填入下方输入框继续补充）`}
                                        </span>
                                      }
                                    >
                                      <Button
                                        variant="ghost"
                                        type="button"
                                        disabled={isRevBusy}
                                        onClick={() => handleAppendRevisionChip(rev.instruction)}
                                        className="h-auto w-full items-start justify-start gap-1.5 rounded-none border-0 p-0 text-left text-xs leading-normal font-normal whitespace-normal text-body hover:not-disabled:bg-transparent hover:not-disabled:text-foreground max-md:min-h-9 pointer-coarse:min-h-9"
                                      >
                                        <span
                                          className="mt-0.5 shrink-0 rounded-xs border border-violet-border bg-violet-soft px-1.5 py-0 text-2xs font-semibold text-violet tabular-nums"
                                        >
                                          #{idx + 1}
                                        </span>
                                        <span className="flex-1 break-words">
                                          {rev.instruction}
                                        </span>
                                        {rev.created_at && (
                                          <span
                                            className="ml-1 shrink-0 text-2xs text-muted-foreground tabular-nums"
                                          >
                                            {formatSnapshotTime(rev.created_at)}
                                          </span>
                                        )}
                                      </Button>
                                    </Tooltip>

                                    <Tooltip content="移除此条历史约束（若已过时或与新要求冲突）" wrapperClassName="shrink-0">
                                      <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        type="button"
                                        disabled={isRevBusy || revisionBusy}
                                        onClick={() => void handleDeleteRevision(rev.id)}
                                        aria-label={`删除第 ${idx + 1} 条历史修改建议`}
                                        className="size-5.5 hover:not-disabled:bg-destructive-soft hover:not-disabled:text-destructive [&_svg:not([class*='size-'])]:size-3"
                                      >
                                        <X />
                                      </Button>
                                    </Tooltip>
                                  </div>
                                ))}
                              </div>
                            </CollapsibleContent>
                          </Collapsible>
                        ) : null}
                      </div>
                    );
                  })()}

                  {activeToolDrawer === 'illustration' && (
                    <div
                      className="border-b border-b-border bg-muted/50 px-3.5 py-3 md:px-5 md:py-4"
                    >
                      {(() => {
                        const { activeSummary, effectiveConfigured } = aiImageStatus;
                        const drawerPreviewUrl = aiImageResult || chapterIllustrationUrl;
                        // 已生成但保存到章节失败的配图：明确显示未保存并提供重试，避免误以为已绑定
                        const unsavedImageUrl = aiImageUnsavedUrlByChapter[currentAiImageKey] || '';
                        const previewIsUnsaved = Boolean(unsavedImageUrl) && drawerPreviewUrl === unsavedImageUrl;

                        return (
                          <div className="flex flex-col gap-3">
                            <div
                              className="flex flex-wrap justify-between items-center gap-2.5"
                            >
                              <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-2">
                                <ImageIcon className="size-4 text-primary" />
                                <span className="text-sm font-semibold text-foreground">
                                  章节配图设置
                                </span>
                              </div>
                              {/* 手机端：标题与收起按钮占第一行，配置入口与开关整组换到下一行 */}
                              <div className="flex flex-wrap items-center gap-2.5 max-md:order-last max-md:basis-full">
                                {canManageLlm && (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    type="button"
                                    onClick={() => navigateWithUnsavedGuard('/settings?tab=llm')}
                                  >
                                    <Settings /> 前往模型配置
                                  </Button>
                                )}
                                <Label
                                  className={cn('gap-1.5 text-xs font-semibold text-foreground', isCurrentChapterStreaming || batchRunning ? 'cursor-not-allowed' : 'cursor-pointer')}
                                >
                                  <Checkbox
                                    checked={enableIllustration}
                                    onCheckedChange={(checked) => setEnableIllustration(checked === true)}
                                    disabled={isCurrentChapterStreaming || batchRunning}
                                  />
                                  生成正文时自动配图
                                </Label>
                              </div>
                              <Tooltip content="收起面板">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  type="button"
                                  onClick={() => setActiveToolDrawer('none')}
                                  aria-label="收起章节配图设置"
                                >
                                  <X />
                                </Button>
                              </Tooltip>
                            </div>

                            <div
                              className="rounded-sm border bg-card px-3 py-2 text-xs leading-normal text-muted-foreground"
                            >
                              每章支持绑定 <strong>1 张</strong>核心示意图（架构图、流程图等）；生成后会直接嵌入正文预览的「插图位置」处（正文中未标注位置时自动附于章末），导出 Word / PDF 时保持完全一致。
                            </div>

                            <div
                              className="grid grid-cols-1 gap-3 md:grid-cols-[1.3fr_1fr_1fr]"
                            >
                              <div>
                                <Label
                                  htmlFor="ai-image-provider-select"
                                  className="mb-1 text-xs"
                                >
                                  配图平台
                                </Label>
                                <Select
                                  value={toSelectValue(aiImageProvider)}
                                  onValueChange={(v) => setAiImageProvider(fromSelectValue(v))}
                                >
                                  <SelectTrigger id="ai-image-provider-select" size="sm">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value={SELECT_EMPTY_VALUE}>跟随平台默认配置（{activeSummary}）</SelectItem>
                                    {aiImageProviders.map((p) => (
                                      <SelectItem key={p.id} value={p.id}>
                                        {p.display_name || p.name}
                                        {p.configured ? '' : '（未配置 AI 配图）'}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                                {!effectiveConfigured && (
                                  <div
                                    className="mt-1 text-2xs text-warning-strong"
                                  >
                                    {canManageLlm
                                      ? '尚未配置 AI 配图服务，请前往「平台设置 → 模型配置」完成设置'
                                      : '尚未配置 AI 配图服务，请联系管理员在平台设置中完成配置'}
                                  </div>
                                )}
                              </div>
                              <div>
                                <Label
                                  htmlFor="ai-image-size-select"
                                  className="mb-1 text-xs"
                                >
                                  配图尺寸
                                </Label>
                                <Select value={aiImageSize} onValueChange={setAiImageSize}>
                                  <SelectTrigger id="ai-image-size-select" size="sm">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="landscape_16_9">横版 16:9（推荐）</SelectItem>
                                    <SelectItem value="landscape_4_3">横版 4:3</SelectItem>
                                    <SelectItem value="portrait_4_3">竖版 4:3</SelectItem>
                                    <SelectItem value="portrait_16_9">竖版 16:9</SelectItem>
                                    <SelectItem value="square_hd">方形 高清</SelectItem>
                                    <SelectItem value="square">方形</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <div className="mb-1 text-xs font-medium text-body">
                                  去水印
                                </div>
                                <Label
                                  className="h-9 cursor-pointer gap-1.5 text-xs font-normal md:h-7.5"
                                >
                                  <Checkbox
                                    checked={removeWatermark}
                                    onCheckedChange={(checked) => setRemoveWatermark(checked === true)}
                                  />
                                  自动去水印
                                </Label>
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <Input
                                size="sm"
                                type="text"
                                value={aiImagePrompt}
                                onChange={(e) => setAiImagePrompt(e.target.value)}
                                disabled={aiImageLoading}
                                placeholder="自定义本章配图描述词（留空则按章节标题生成）"
                                className="min-w-0 flex-[1_1_100%] md:flex-1"
                              />
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                onClick={() => void handleGenerateAiImage()}
                                disabled={aiImageLoading || (!aiImagePrompt.trim() && !selectedChapter?.title)}
                              >
                                {aiImageLoading ? (
                                  <Spinner aria-hidden="true" className="size-3" />
                                ) : (
                                  <ImageIcon />
                                )}
                                {aiImageLoading
                                  ? '生成中...'
                                  : drawerPreviewUrl
                                    ? '替换本章配图'
                                    : '生成本章配图'}
                              </Button>
                            </div>

                            {aiImageProgress && (
                              <Alert variant="info">
                                <Spinner aria-hidden="true" />
                                <AlertDescription className="text-xs font-semibold">
                                  {aiImageProgress.message}
                                </AlertDescription>
                                <AlertAction className="gap-2.5">
                                  <span
                                    className="text-xs font-semibold tabular-nums"
                                  >
                                    {aiImageProgress.progress}%
                                    {aiImageProgress.elapsed > 0 ? ` · ${aiImageProgress.elapsed}s` : ''}
                                  </span>
                                  <Button
                                    variant="danger"
                                    size="sm"
                                    type="button"
                                    onClick={() => void handleCancelAiImageTask(selectedChapterId)}
                                    className="h-6 px-2 py-0 text-2xs"
                                  >
                                    <Square /> 取消生成配图
                                  </Button>
                                </AlertAction>
                                <Progress
                                  aria-label="配图生成进度"
                                  value={Math.min(100, Math.max(8, aiImageProgress.progress))}
                                  className="col-span-full mt-1 h-1.25"
                                />
                              </Alert>
                            )}

                            {drawerPreviewUrl && (
                              <div
                                className="flex flex-col items-stretch gap-3 rounded-md border bg-card p-2.5 md:flex-row md:items-center"
                              >
                                <img
                                  className="w-full h-auto shrink-0 rounded-sm border object-cover max-md:max-h-50 md:w-50 md:h-30"
                                  src={drawerPreviewUrl}
                                  alt="当前章节已绑定 AI 配图预览"
                                />
                                <div className="flex min-w-0 flex-1 flex-col gap-2">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    {previewIsUnsaved ? (
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-xs font-semibold text-destructive">
                                          配图未保存到本章，导出时不会包含
                                        </span>
                                        <Button
                                          variant="secondary"
                                          size="sm"
                                          type="button"
                                          onClick={() => void handleSelectHistoryImage(unsavedImageUrl)}
                                          disabled={aiImageLoading}
                                        >
                                          <RefreshCw />
                                          <span>重新保存</span>
                                        </Button>
                                      </div>
                                    ) : (
                                      <div className="text-xs font-semibold text-success-strong">
                                        已绑定本章配图（导出 Word / PDF 自动嵌入）
                                      </div>
                                    )}
                                    {selectedProjectId && selectedChapterId && !previewIsUnsaved && (
                                      <Button
                                        variant="danger"
                                        size="sm"
                                        type="button"
                                        onClick={() => void handleRemoveChapterIllustration()}
                                        disabled={aiImageLoading || illustrationRemoving || Boolean(illustrationRestoringVersionId)}
                                        className="h-6.5 px-2.5 py-0 text-xs"
                                      >
                                        {illustrationRemoving ? (
                                          <Spinner aria-hidden="true" className="size-3" />
                                        ) : (
                                          <Trash2 className="size-3" />
                                        )}
                                        <span>{illustrationRemoving ? '移除中...' : '移除本章配图'}</span>
                                      </Button>
                                    )}
                                  </div>

                                  {/* 基于上一轮提示词输入修改意见微调重绘 */}
                                  <div className="flex flex-wrap items-center gap-2">
                                    <Input
                                      size="sm"
                                      type="text"
                                      value={aiImageRefinement}
                                      onChange={(e) => setAiImageRefinement(e.target.value)}
                                      disabled={aiImageLoading || illustrationRemoving}
                                      placeholder="输入微调修改意见（如：改为深蓝科技配色、增加数据流向箭头、精简文字）"
                                      className="min-w-0 flex-[1_1_100%] md:flex-1"
                                    />
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      type="button"
                                      disabled={aiImageLoading || illustrationRemoving || !aiImageRefinement.trim()}
                                      onClick={() => {
                                        const activeVerPrompt =
                                          chapterIllustrationVersions.find((v) => v.is_current)?.prompt ||
                                          chapterIllustrationVersions[0]?.prompt ||
                                          aiImageHistory[0]?.prompt ||
                                          '';
                                        const basePrev =
                                          aiImagePrompt.trim() ||
                                          activeVerPrompt.trim() ||
                                          (selectedChapter?.title
                                            ? `Professional technical diagram for bidding section: ${selectedChapter.title}`
                                            : '');
                                        void handleGenerateAiImage(undefined, {
                                          refinementInstruction: aiImageRefinement.trim(),
                                          previousPrompt: basePrev,
                                        });
                                      }}
                                    >
                                      <Wand2 className="size-3.5" />
                                      <span>微调重绘</span>
                                    </Button>
                                  </div>
                                </div>
                              </div>
                            )}

                            {/* 持久化本地历史配图缩略图（移除当前图后仍保留，支持误删一键找回；最多 5 版） */}
                            {(chapterIllustrationVersions.length > 0 || illustrationVersionsLoading) && (
                              <div className="flex flex-col gap-1.5 rounded-md border bg-card px-3 py-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                    <History className="size-3.5 text-primary" />
                                    <span>
                                      持久历史配图（{chapterIllustrationVersions.length}/5 版，点击缩略图一键回退）
                                    </span>
                                  </div>
                                  {illustrationVersionsLoading && (
                                    <Spinner aria-hidden="true" className="size-3 text-muted-foreground" />
                                  )}
                                </div>
                                <div className="flex flex-wrap gap-2">
                                  {chapterIllustrationVersions.map((ver, idx) => {
                                    const isRestoring = illustrationRestoringVersionId === ver.version_id;
                                    const tipText = [
                                      ver.is_current ? '【当前使用】' : `历史版本 #${idx + 1}`,
                                      ver.prompt ? `提示词：${ver.prompt}` : '',
                                      ver.created_at ? `时间：${ver.created_at}` : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' · ');
                                    return (
                                      <Tooltip key={ver.version_id} content={tipText}>
                                        <Button
                                          variant="ghost"
                                          type="button"
                                          className={cn(
                                            'relative h-auto rounded-sm bg-transparent p-0.5 leading-none hover:not-disabled:bg-transparent',
                                            ver.is_current
                                              ? 'border-2 border-primary ring-1 ring-primary/30'
                                              : 'border border-border hover:border-primary/60',
                                          )}
                                          onClick={() => void handleRestoreIllustrationVersion(ver.version_id)}
                                          disabled={
                                            aiImageLoading ||
                                            illustrationRemoving ||
                                            Boolean(illustrationRestoringVersionId) ||
                                            Boolean(ver.is_current && chapterHasIllustration)
                                          }
                                          aria-label={`恢复历史配图版本 ${idx + 1}`}
                                          aria-pressed={Boolean(ver.is_current)}
                                        >
                                          <img
                                            className="h-11 w-16 rounded-xs object-cover"
                                            src={ver.data_url}
                                            alt={ver.prompt || `历史配图 ${idx + 1}`}
                                          />
                                          {ver.is_current && (
                                            <span className="absolute right-0.5 bottom-0.5 rounded-xs bg-primary px-1 py-0.5 text-[10px] leading-none font-semibold text-primary-foreground">
                                              当前
                                            </span>
                                          )}
                                          {isRestoring && (
                                            <span className="absolute inset-0 flex items-center justify-center rounded-xs bg-background/70">
                                              <Spinner aria-hidden="true" className="size-3.5" />
                                            </span>
                                          )}
                                        </Button>
                                      </Tooltip>
                                    );
                                  })}
                                </div>
                              </div>
                            )}

                            {/* 会话内未落盘历史兜底（仅当后端持久版本为空且本地有历史时显示） */}
                            {chapterIllustrationVersions.length === 0 && aiImageHistory.length > 1 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {aiImageHistory.slice(0, 4).map((item, idx) => (
                                  <Tooltip key={idx} content={item.prompt}>
                                    <Button
                                      variant="ghost"
                                      type="button"
                                      className={cn(
                                        'h-auto rounded-xs bg-transparent p-0 leading-none hover:not-disabled:bg-transparent',
                                        drawerPreviewUrl === item.url ? 'border-2 border-primary' : 'border-border',
                                      )}
                                      onClick={() => void handleSelectHistoryImage(item.url)}
                                      disabled={aiImageLoading}
                                      aria-label="使用此配图"
                                      aria-pressed={drawerPreviewUrl === item.url}
                                    >
                                      <img
                                        className="w-12 h-8.5 rounded-xs object-cover"
                                        src={item.url}
                                        alt=""
                                      />
                                    </Button>
                                  </Tooltip>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {/* 4. 保存/重写即时提示与流式生成质检（lint）温和提示 */}
                  {chapterLint && !isCurrentChapterStreaming && (() => {
                    const bannedHitsRaw = Array.isArray(chapterLint.banned_hits)
                      ? chapterLint.banned_hits
                      : [];
                    const bannedFromHits = bannedHitsRaw
                      .map((h) => {
                        if (typeof h === 'string') return h;
                        if (h && typeof h === 'object') {
                          const obj = h as { phrase?: unknown; count?: unknown };
                          const phrase = String(obj.phrase || '').trim();
                          const count = Number(obj.count ?? 0);
                          return phrase ? (count > 1 ? `${phrase}(×${count})` : phrase) : '';
                        }
                        return '';
                      })
                      .filter(Boolean);
                    const banned =
                      bannedFromHits.length > 0
                        ? bannedFromHits
                        : Array.isArray(chapterLint.banned_phrases)
                          ? chapterLint.banned_phrases.map(String).filter(Boolean)
                          : Array.isArray(chapterLint.generic_phrases)
                            ? chapterLint.generic_phrases.map(String).filter(Boolean)
                            : [];
                    const placeholders = Number(chapterLint.placeholder_count ?? chapterLint.todo_count ?? 0);
                    const lintWarnings = Array.isArray(chapterLint.warnings)
                      ? chapterLint.warnings.map(String).filter(Boolean)
                      : [];
                    if (banned.length === 0 && placeholders === 0 && lintWarnings.length === 0) return null;
                    return (
                      <div className="px-3.5 pt-2.5 pb-0 md:px-5 md:pt-3">
                        <Alert variant="info">
                          <Info />
                          <AlertTitle className="text-xs">标书正文质量提示</AlertTitle>
                          <AlertDescription className="flex flex-col gap-1 text-xs">
                            {banned.length > 0 && (
                              <div>检出可替换套话：{banned.slice(0, 6).join('、')}</div>
                            )}
                            {placeholders > 0 && (
                              <div>正文含 {placeholders} 处「【待补】」占位信息，建议结合企业真实数据进行补充。</div>
                            )}
                            {lintWarnings.length > 0 && (
                              <div>{lintWarnings.slice(0, 3).join('；')}</div>
                            )}
                          </AlertDescription>
                          <AlertAction>
                            <Button
                              variant="soft"
                              size="sm"
                              type="button"
                              disabled={expandLoading || !streamContent.trim()}
                              onClick={() => {
                                void handleRunChapterExpand('quantify', '');
                              }}
                            >
                              <Wand2 />
                              <span>一键量化精修</span>
                            </Button>
                          </AlertAction>
                          <AlertClose onClick={() => setChapterLint(null)} aria-label="忽略提示" tooltip="忽略提示" />
                        </Alert>
                      </div>
                    );
                  })()}

                  {/* 章节生成、批量、配图、精修、回退等操作的错误就近显示在章节工作台内 */}
                  {error && <div className="px-5 pt-3 pb-0">{renderErrorBar()}</div>}

                  {chapterSaveMsg && (
                    <div className="px-5 pt-3 pb-0">
                      <Alert variant={chapterSaveMsg.type === 'success' ? 'success' : 'danger'}>
                        {chapterSaveMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
                        <AlertDescription>{chapterSaveMsg.text}</AlertDescription>
                      </Alert>
                    </div>
                  )}

                  {/* 4.5 可折叠历史版本快照与一键回退面板（与工具栏抽屉互斥） */}
                  {activeToolDrawer === 'versions' && chapterVersions.length > 0 && !isCurrentChapterStreaming && (
                    <div
                      className="flex flex-col gap-2.5 border-b border-b-border bg-muted/50 px-3.5 py-3 md:px-5 md:py-3.5"
                    >
                      <div
                        className="flex flex-wrap justify-between items-center gap-2.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <History className="size-4 text-primary" />
                          <span className="text-sm font-semibold text-foreground">
                            历史版本
                          </span>
                        </div>
                        <Tooltip content="收起历史版本面板">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            onClick={() => {
                              setActiveToolDrawer('none');
                              setPreviewVersionId(null);
                            }}
                            aria-label="收起历史版本面板"
                          >
                            <X />
                          </Button>
                        </Tooltip>
                      </div>

                      <div className="flex flex-col gap-2">
                        {chapterVersions.map((ver, idx) => {
                          const sourceMeta = getVersionSourceMeta(ver.source);
                          const isPreviewing = previewVersionId === ver.id;
                          const isRestoring = restoringVersionId === ver.id;
                          const previewText =
                            ver.preview?.trim() ||
                            (ver.content || '').replace(/\s+/g, ' ').trim().slice(0, 140);

                          return (
                            <div
                              className="flex flex-col gap-2 rounded-md border bg-card px-3.5 py-3"
                              key={ver.id}
                            >
                              <div
                                className="flex flex-wrap justify-between items-center gap-2.5"
                              >
                                <div className="flex min-w-0 flex-wrap flex-[1_1_200px] items-center gap-2">
                                  <span
                                    className={cn('text-xs font-bold tabular-nums', idx === 0 ? 'text-primary' : 'text-foreground')}
                                  >
                                    #{idx + 1}
                                    {idx === 0 ? ' 最新备份' : ''}
                                  </span>
                                  <Badge variant={sourceMeta.tone}>
                                    {sourceMeta.label}
                                  </Badge>
                                  {ver.note && ver.note !== sourceMeta.label && (
                                    <span
                                      className="text-xs font-medium text-body"
                                    >
                                      {ver.note}
                                    </span>
                                  )}
                                  {ver.created_at && (
                                    <span
                                      className="text-2xs text-muted-foreground tabular-nums"
                                      title={ver.created_at}
                                    >
                                      {formatSnapshotTime(ver.created_at)}
                                    </span>
                                  )}
                                  <Badge
                                    variant="neutral"
                                    className="tabular-nums"
                                  >
                                    {(ver.word_count || 0).toLocaleString()} 字
                                  </Badge>
                                </div>

                                <div className="flex shrink-0 items-center gap-1.5">
                                  <Button
                                    variant={isPreviewing ? 'soft' : 'secondary'}
                                    size="sm"
                                    type="button"
                                    onClick={() =>
                                      setPreviewVersionId((prev) => (prev === ver.id ? null : ver.id))
                                    }
                                    className="h-6.5 px-2.5 py-0 text-xs"
                                  >
                                    <Eye />
                                    {isPreviewing ? '收起全文' : '查看全文'}
                                  </Button>

                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    type="button"
                                    disabled={isCurrentChapterStreaming || restoringVersionId !== null}
                                    onClick={() => void handleRestoreVersion(ver.id)}
                                    className="h-6.5 px-2.5 py-0 text-xs"
                                  >
                                    {isRestoring ? (
                                      <Spinner aria-hidden="true" className="size-3" />
                                    ) : (
                                      <RotateCcw />
                                    )}
                                    {isRestoring ? '回退中...' : '回退到此版本'}
                                  </Button>
                                </div>
                              </div>

                              {previewText && (
                                <div
                                  className="line-clamp-2 text-xs leading-normal text-muted-foreground"
                                >
                                  {previewText}
                                </div>
                              )}

                              {isPreviewing && (
                                <pre
                                  className="mx-0 mt-0.5 mb-0 max-h-70 overflow-y-auto rounded-sm border bg-muted/50 px-3.5 py-3 font-sans text-xs leading-relaxed whitespace-pre-wrap break-words text-body"
                                >
                                  {ver.content}
                                </pre>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 4.6 统一新旧对比预览（涵盖整章/小节重新生成、局部框选段落改写与一键量化精修） */}
                  {expandProgress && (
                    <div className="px-3.5 pt-3 pb-0 md:px-5">
                      <Alert variant="info">
                        <Spinner aria-hidden="true" />
                        <AlertDescription className="text-xs font-semibold">
                          {expandTaskChapterId && expandTaskChapterId !== selectedChapterId
                            ? '后台正在改写另一章节...'
                            : expandProgress.message}
                        </AlertDescription>
                        <AlertAction className="gap-2.5">
                          <span className="text-xs font-semibold tabular-nums">
                            {expandProgress.progress}%
                            {expandProgress.elapsed > 0 ? ` · ${expandProgress.elapsed}s` : ''}
                          </span>
                          <Button
                            variant="danger"
                            size="sm"
                            type="button"
                            onClick={() => void handleCancelExpandTask()}
                            className="h-6 px-2 py-0 text-2xs"
                          >
                            <Square /> 取消改写
                          </Button>
                        </AlertAction>
                        <Progress
                          aria-label="改写进度"
                          value={Math.min(100, Math.max(10, expandProgress.progress))}
                          className="col-span-full mt-1 h-1.25"
                        />
                      </Alert>
                    </div>
                  )}

                  {!isSelectedChapterStreaming && (expandPreview || rewriteDiff) && (() => {
                    const isPendingExpand = Boolean(expandPreview);
                    const originalText = isPendingExpand
                      ? expandPreview?.original || ''
                      : rewriteDiff?.original || '';
                    const revisedText = isPendingExpand
                      ? expandPreview?.revised || ''
                      : rewriteDiff?.revised || '';
                    const compareLabel = isPendingExpand
                      ? expandSelectionRange
                        ? '局部选区改写对比'
                        : 'AI 精修对比预览'
                      : rewriteDiff?.label || '重新生成对比';
                    const compareInstruction = isPendingExpand
                      ? undefined
                      : rewriteDiff?.instruction;
                    const diff = buildParagraphDiff(originalText, revisedText);
                    const canToggleDiffMode = diff.sameCount > 0 && diff.changedCount > 0;
                    const activeDiffRows =
                      canToggleDiffMode && diffViewMode === 'changes'
                        ? diff.changedOnlyRows
                        : diff.rows;
                    const deltaPrefix = diff.deltaChars > 0 ? '+' : '';

                    return (
                      <div className="mx-3.5 mt-3 mb-0 flex flex-col gap-2.5 rounded-lg border border-primary-border bg-card px-3.5 py-3 md:mx-5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <Badge variant="primary">{compareLabel}</Badge>
                            <span className="text-muted-foreground tabular-nums">
                              原稿 {diff.originalChars.toLocaleString()} 字 → 新稿{' '}
                              <strong className="text-foreground">
                                {diff.revisedChars.toLocaleString()} 字
                              </strong>
                              {diff.deltaChars !== 0 && (
                                <span
                                  className={cn(
                                    'ml-1 font-medium',
                                    diff.deltaChars > 0 ? 'text-success-strong' : 'text-warning-strong',
                                  )}
                                >
                                  （{deltaPrefix}
                                  {diff.deltaChars.toLocaleString()} 字）
                                </span>
                              )}
                            </span>
                            {diff.changedCount > 0 && (
                              <Badge variant="neutral" size="sm" className="tabular-nums">
                                变更 {diff.changedCount} 处
                              </Badge>
                            )}
                            {canToggleDiffMode && (
                              <ToggleGroup
                                type="single"
                                variant="segmented"
                                size="sm"
                                rovingFocus={false}
                                aria-label="对比视图模式"
                                value={diffViewMode}
                                onValueChange={(next) => {
                                  if (next === 'changes' || next === 'all') {
                                    setDiffViewMode(next);
                                  }
                                }}
                              >
                                <ToggleGroupItem value="changes" className="h-6 px-2 text-2xs">
                                  仅看变更
                                </ToggleGroupItem>
                                <ToggleGroupItem value="all" className="h-6 px-2 text-2xs">
                                  查看全文
                                </ToggleGroupItem>
                              </ToggleGroup>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {isPendingExpand ? (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => {
                                    if (selectedChapterId) {
                                      delete completedExpandByChapterRef.current[selectedChapterId];
                                    }
                                    setExpandPreview(null);
                                    setExpandSelectionRange(null);
                                  }}
                                  disabled={expandApplying}
                                >
                                  放弃
                                </Button>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  onClick={() => void handleApplyExpandPreview()}
                                  disabled={expandApplying}
                                >
                                  <Check />
                                  <span>
                                    {expandApplying
                                      ? '应用中...'
                                      : expandSelectionRange
                                        ? '确认替换选区并保存'
                                        : '确认应用并保存版本'}
                                  </span>
                                </Button>
                              </>
                            ) : (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => void handleRevertRewriteDiff()}
                                  disabled={rewriteDiffReverting}
                                >
                                  {rewriteDiffReverting ? (
                                    <Spinner aria-hidden="true" className="size-3" />
                                  ) : (
                                    <RotateCcw />
                                  )}
                                  <span>{rewriteDiffReverting ? '回退中...' : '回退原稿'}</span>
                                </Button>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  onClick={handleDismissRewriteDiff}
                                  disabled={rewriteDiffReverting}
                                >
                                  <Check />
                                  <span>保留新版</span>
                                </Button>
                              </>
                            )}
                          </div>
                        </div>

                        {compareInstruction && (
                          <div className="line-clamp-1 text-2xs text-muted-foreground">
                            本次要求：{compareInstruction}
                          </div>
                        )}

                        <div className="max-h-72 overflow-y-auto rounded-sm border bg-muted/20 text-xs leading-relaxed">
                          <div className="sticky top-0 z-10 grid grid-cols-1 border-b bg-muted/95 font-semibold backdrop-blur-xs md:grid-cols-2">
                            <div className="px-3 py-1.5 text-muted-foreground md:border-r">
                              原稿（修改前）
                            </div>
                            <div className="hidden px-3 py-1.5 text-primary md:block">
                              {isPendingExpand ? '新稿预览（确认后覆盖正文）' : '新稿（已自动保存）'}
                            </div>
                          </div>
                          {activeDiffRows.map((row, rIdx) =>
                            row.kind === 'ellipsis' ? (
                              <div
                                key={`ell-${rIdx}`}
                                className="border-b bg-muted/40 px-3 py-1 text-center text-2xs text-muted-foreground last:border-b-0"
                              >
                                ⋯ 省略 {row.omittedCount} 处未变更内容 ⋯
                              </div>
                            ) : (
                              <div
                                key={`row-${rIdx}`}
                                className="grid grid-cols-1 border-b last:border-b-0 md:grid-cols-2"
                              >
                                <div
                                  className={cn(
                                    'px-3 py-1.5 whitespace-pre-wrap break-words md:border-r',
                                    row.kind === 'removed' || row.kind === 'changed'
                                      ? 'bg-destructive-soft/45 text-body'
                                      : row.kind === 'added'
                                        ? 'bg-muted/25 text-muted-foreground/50'
                                        : 'text-muted-foreground',
                                  )}
                                >
                                  {row.left !== undefined ? (row.left || '\u00A0') : '—'}
                                </div>
                                <div
                                  className={cn(
                                    'px-3 py-1.5 whitespace-pre-wrap break-words',
                                    row.kind === 'added' || row.kind === 'changed'
                                      ? 'bg-success-soft/45 text-foreground'
                                      : row.kind === 'removed'
                                        ? 'bg-muted/25 text-muted-foreground/50'
                                        : 'text-muted-foreground',
                                  )}
                                >
                                  {row.right !== undefined ? (row.right || '\u00A0') : '—'}
                                </div>
                              </div>
                            ),
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {/* 4.7 批量任务后台配图非阻断温和状态条 */}
                  {isSelectedChapterBatchIllustrating &&
                    !chapterIllustrationUrl &&
                    !isSelectedChapterBatchGenerating &&
                    !isSelectedChapterStreaming && (
                      <div className="px-5 pt-3 pb-0">
                        <Alert variant="info">
                          <Spinner aria-hidden="true" />
                          <AlertDescription className="text-xs">
                            正文已可读，后台正在生成本章 AI 配图...
                          </AlertDescription>
                        </Alert>
                      </div>
                    )}

                  {/* 5. 正文阅读与编辑主体区 */}
                  {subsectionGenerating && activeSubsection ? (
                    <Empty className="gap-3 px-6 py-19">
                      <Spinner aria-hidden="true" className="size-6 text-primary" />
                      <EmptyTitle>
                        {subsectionRevisionInstruction.trim()
                          ? `正在按意见重写小节《${activeSubsection.title}》...`
                          : `正在单独生成小节《${activeSubsection.title}》...`}
                      </EmptyTitle>
                      <EmptyDescription className="max-w-120">
                        仅更新本小节，同章其他小节内容一字不改，完成后自动备份整章版本历史。
                      </EmptyDescription>
                    </Empty>
                  ) : isSelectedChapterBatchGenerating && !isSelectedChapterStreaming ? (
                    <Empty className="gap-3 px-6 py-19">
                      <Spinner aria-hidden="true" className="size-6 text-primary" />
                      <EmptyTitle>
                        {(selectedBatchActiveChapter?.chars || 0) > 0
                          ? `正在撰写本章 · 已产出 ${selectedBatchActiveChapter!.chars.toLocaleString()} 字`
                          : '正在撰写本章正文...'}
                      </EmptyTitle>
                      {(selectedBatchActiveChapter?.subProgress || batchProgress?.message) && (
                        <EmptyDescription className="max-w-120">
                          {selectedBatchActiveChapter?.subProgress || batchProgress?.message}
                        </EmptyDescription>
                      )}
                    </Empty>
                  ) : chapterLoading && !isSelectedChapterStreaming ? (
                    <Empty className="gap-2.5 px-6 py-19">
                      <Spinner aria-hidden="true" className="size-6 text-primary" />
                      <p className="text-sm text-muted-foreground">正在加载本章正文...</p>
                    </Empty>
                  ) : !isSelectedChapterStreaming &&
                    !manualEditMode &&
                    (activeSubsection ? !subsectionContent : !streamContent) ? (
                    <Empty className="gap-5 px-6 py-18">
                      <EmptyHeader>
                        <EmptyMedia>
                          <PenTool className="size-8 text-muted-foreground/70" />
                        </EmptyMedia>
                        <EmptyTitle>
                          {activeSubsection
                            ? `小节《${activeSubsection.title}》尚未撰写`
                            : '本章尚未生成正文'}
                        </EmptyTitle>
                        <EmptyDescription className="max-w-115">
                          {activeSubsection
                            ? '可单独撰写本小节并按大纲顺序精准插入本章，同章其他已写小节保持不变。'
                            : '可一键结合招标要点与补充素材撰写本章，也可先补充素材或输入写作要求后再生成。'}
                        </EmptyDescription>
                      </EmptyHeader>
                      <EmptyContent className="max-w-none">
                        <Button
                          variant="primary"
                          type="button"
                          disabled={
                            (Boolean(activeSubsection) && subsectionGenerating) ||
                            batchRunning ||
                            !selectedChapterId
                          }
                          onClick={() => {
                            if (activeSubsection) {
                              void handleGenerateSubsection({
                                revisionInstruction: subsectionRevisionInstruction.trim(),
                              });
                            } else {
                              void handleStreamGenerate(selectedChapterId, {
                                revisionInstruction: revisionInstruction.trim() || undefined,
                                useExistingContent: false,
                                targetSubNodeIds:
                                  validTargetSubNodeIds.length > 0
                                    ? validTargetSubNodeIds
                                    : undefined,
                              });
                            }
                          }}
                        >
                          <Sparkles />
                          {activeSubsection
                            ? 'AI 撰写本小节正文'
                            : validTargetSubNodeIds.length > 0
                              ? `AI 生成已选 (${validTargetSubNodeIds.length})`
                              : 'AI 撰写本章正文'}
                        </Button>
                        <Button
                          variant="secondary"
                          type="button"
                          onClick={() => {
                            setManualEditMode(true);
                            setTimeout(() => manualEditorRef.current?.focus(), 0);
                          }}
                        >
                          <Edit3 /> 直接手动编写 / 粘贴
                        </Button>
                        <Button
                          variant="ghost"
                          type="button"
                          onClick={() => {
                            setActiveToolDrawer('revision');
                          }}
                        >
                          <BookOpen /> 按要求 / 指定小节生成
                        </Button>
                      </EmptyContent>
                    </Empty>
                  ) : manualEditMode && !isSelectedChapterStreaming ? (
                    <div
                      className="flex flex-col gap-2 px-3.5 pt-3 pb-4 md:px-6 md:pt-4 md:pb-5"
                    >
                      <div
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="ml-auto flex flex-wrap items-center gap-1.5">
                          {(() => {
                            const placeholderMenuBody = (
                              <>
                                <div className="flex items-center justify-between gap-2">
                                  <Tabs
                                    value={placeholderMenuTab}
                                    onValueChange={(next) => setPlaceholderMenuTab(next as 'company' | 'cert')}
                                    className="min-w-0 flex-1"
                                  >
                                    <TabsList size="sm" aria-label="插入内容类别" className="w-full">
                                      <TabsTrigger value="company" className="flex-1">企业信息项</TabsTrigger>
                                      <TabsTrigger value="cert" className="flex-1">证照原件贴图位</TabsTrigger>
                                    </TabsList>
                                  </Tabs>
                                  <Tooltip content="关闭菜单">
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      type="button"
                                      onClick={() => setShowPlaceholderMenu(false)}
                                      aria-label="关闭菜单"
                                    >
                                      <X />
                                    </Button>
                                  </Tooltip>
                                </div>

                                <div className="flex max-h-[calc(72dvh_-_110px)] flex-col gap-2 overflow-y-auto pr-0.5 md:max-h-70">
                                  {placeholderMenuTab === 'company' ? (
                                    <>
                                      <div>
                                        <div className="mb-1.5 text-2xs font-semibold text-muted-foreground">
                                          企业基础信息（导出时自动从企业档案本地填充）
                                        </div>
                                        <div
                                          className="grid grid-cols-1 gap-1.5 md:grid-cols-2"
                                        >
                                          {COMPANY_QUICK_INSERT_ITEMS.filter((it) => it.group === 'basic').map((item) => (
                                            <Button
                                              variant="ghost"
                                              className={cn(PLACEHOLDER_ITEM_CLASS, 'flex-col items-start gap-0.5 border-border bg-muted/50 px-2 hover:not-disabled:bg-muted')}
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                            >
                                              <span className="text-xs font-medium text-foreground">
                                                {item.label}
                                              </span>
                                            </Button>
                                          ))}
                                        </div>
                                      </div>

                                      <div>
                                        <div className="mb-1.5 flex items-center gap-1 text-2xs font-semibold text-violet-strong">
                                          <Lock className="size-3" />
                                          <span>本地敏感身份信息（永不传 AI / 知识库，仅导出自动填充）</span>
                                        </div>
                                        <div
                                          className="grid grid-cols-1 gap-1.5 md:grid-cols-2"
                                        >
                                          {COMPANY_QUICK_INSERT_ITEMS.filter((it) => it.group === 'sensitive').map((item) => (
                                            <Button
                                              variant="ghost"
                                              className={cn(PLACEHOLDER_ITEM_CLASS, 'flex-col items-start gap-0.5 border-violet-border bg-violet-soft px-2 hover:not-disabled:bg-violet-border/40', item.blockLine && 'md:col-span-2')}
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                            >
                                              <span className="text-xs font-medium text-violet-strong">
                                                {item.label}
                                              </span>
                                            </Button>
                                          ))}
                                        </div>
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div>
                                        <div className="mb-1.5 text-2xs font-semibold text-muted-foreground">
                                          主体与身份证明
                                        </div>
                                        <div className="flex flex-col gap-1.5">
                                          {CERT_QUICK_INSERT_ITEMS.filter((it) => it.group === 'cert_core').map((item) => (
                                            <Button
                                              variant="ghost"
                                              className={cn(
                                                PLACEHOLDER_ITEM_CLASS,
                                                'flex-wrap justify-between gap-x-2 gap-y-1.5',
                                                item.sensitive
                                                  ? 'border-violet-border bg-violet-soft/50 hover:not-disabled:bg-violet-soft'
                                                  : 'border-teal-border bg-teal-soft hover:not-disabled:bg-teal-border/40',
                                              )}
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                            >
                                              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                                                {item.sensitive ? <Lock className="size-3 text-violet-strong" /> : <Stamp className="size-3 text-teal" />}
                                                <span>{item.label}</span>
                                              </span>
                                            </Button>
                                          ))}
                                        </div>
                                      </div>

                                      <div>
                                        <div className="mb-1.5 text-2xs font-semibold text-muted-foreground">
                                          体系认证与资质证明
                                        </div>
                                        <div className="flex flex-col gap-1.5">
                                          {CERT_QUICK_INSERT_ITEMS.filter((it) => it.group === 'cert_qual').map((item) => (
                                            <Button
                                              variant="ghost"
                                              className={cn(PLACEHOLDER_ITEM_CLASS, 'flex-wrap justify-between gap-x-2 gap-y-1.5 border-border bg-muted/50 hover:not-disabled:bg-muted')}
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                            >
                                              <span className="text-xs font-medium text-foreground">
                                                {item.label}
                                              </span>
                                            </Button>
                                          ))}
                                        </div>
                                      </div>
                                    </>
                                  )}
                                </div>

                                <div
                                  className="flex flex-wrap items-center justify-between gap-2 border-t border-t-border pt-2 text-2xs text-muted-foreground"
                                >
                                  <span>暗标模式下导出时自动屏蔽全部企业信息项与证照</span>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    type="button"
                                    onClick={() => {
                                      setShowPlaceholderMenu(false);
                                      navigateWithUnsavedGuard(
                                        buildKnowledgeJumpRoute(placeholderMenuTab === 'cert' ? 'assets' : 'profile'),
                                      );
                                    }}
                                    className="h-5.5 px-1.5 py-0 text-2xs text-primary hover:not-disabled:text-primary"
                                  >
                                    <span>{canWriteCompany ? '管理档案/证照' : '查看档案/证照'}</span>
                                    <ArrowRight />
                                  </Button>
                                </div>
                              </>
                            );
                            const placeholderTriggerClass = 'px-2.5 py-0 text-xs md:h-6.5';
                            const placeholderTriggerContent = (
                              <>
                                <Building2 />
                                <span>插入企业字段 / 证照</span>
                                <ChevronDown />
                              </>
                            );
                            // 插入后焦点已回到编辑器光标处时，关闭菜单不再把焦点还给触发按钮
                            const keepEditorFocus = (event: Event) => {
                              if (document.activeElement === manualEditorRef.current) event.preventDefault();
                            };
                            if (isMobile) {
                              return (
                                <>
                                  <Button
                                    variant={showPlaceholderMenu ? 'primary' : 'soft'}
                                    size="sm"
                                    type="button"
                                    onClick={() => setShowPlaceholderMenu((prev) => !prev)}
                                    aria-expanded={showPlaceholderMenu}
                                    className={placeholderTriggerClass}
                                  >
                                    {placeholderTriggerContent}
                                  </Button>
                                  <Sheet open={showPlaceholderMenu} onOpenChange={setShowPlaceholderMenu}>
                                    <SheetContent
                                      side="bottom"
                                      showCloseButton={false}
                                      onCloseAutoFocus={keepEditorFocus}
                                      className="max-h-[72dvh] gap-2 p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]"
                                    >
                                      <SheetTitle className="sr-only">快捷插入企业字段与证照标签</SheetTitle>
                                      {placeholderMenuBody}
                                    </SheetContent>
                                  </Sheet>
                                </>
                              );
                            }
                            return (
                              <Popover open={showPlaceholderMenu} onOpenChange={setShowPlaceholderMenu}>
                                <PopoverTrigger asChild>
                                  <Button
                                    variant={showPlaceholderMenu ? 'primary' : 'soft'}
                                    size="sm"
                                    type="button"
                                    className={placeholderTriggerClass}
                                  >
                                    {placeholderTriggerContent}
                                  </Button>
                                </PopoverTrigger>
                                <PopoverContent
                                  align="end"
                                  aria-label="快捷插入企业字段与证照标签"
                                  onCloseAutoFocus={keepEditorFocus}
                                  className="flex w-[min(430px,calc(100vw-1.5rem))] flex-col gap-2 p-2.5"
                                >
                                  {placeholderMenuBody}
                                </PopoverContent>
                              </Popover>
                            );
                          })()}

                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={handleInsertIllustrationPlaceholder}
                            className="h-6.5 px-2.5 py-0 text-xs"
                          >
                            <ImageIcon /> 在光标处插入 [插图位置]
                          </Button>
                        </div>
                      </div>
                      <Textarea
                        ref={manualEditorRef}
                        value={activeSubsection ? subsectionContent : streamContent}
                        onSelect={(e) => {
                          const el = e.currentTarget;
                          const sel = el.value.slice(el.selectionStart, el.selectionEnd).trim();
                          setEditorSelectionLength(sel.length);
                        }}
                        onKeyUp={(e) => {
                          const el = e.currentTarget;
                          const sel = el.value.slice(el.selectionStart, el.selectionEnd).trim();
                          setEditorSelectionLength(sel.length);
                        }}
                        onMouseUp={(e) => {
                          const el = e.currentTarget;
                          const sel = el.value.slice(el.selectionStart, el.selectionEnd).trim();
                          setEditorSelectionLength(sel.length);
                        }}
                        onChange={(e) => {
                          if (activeSubsection) {
                            setSubsectionContent(e.target.value);
                            setSubsectionDirty(true);
                          } else {
                            setStreamContent(e.target.value);
                            setContentDirty(true);
                          }
                        }}
                        placeholder={
                          activeSubsection
                            ? `在此直接输入或修改小节《${activeSubsection.title}》正文，完成后点击「保存小节」...`
                            : '在此直接输入、补充修改或粘贴本章正文内容，完成后点击「保存修改」...'
                        }
                        className="min-h-[52dvh] border-border px-3.5 py-3 leading-relaxed text-foreground md:min-h-125 md:px-5 md:py-4 md:text-base"
                      />
                    </div>
                  ) : isSelectedChapterStreaming ? (
                    <div className="flex flex-col">
                      {selectedChapterTaskProgressMsg && (
                        <div className="flex items-center gap-2 border-b border-b-primary-border/60 bg-primary-soft/50 px-3.5 py-2 text-xs font-medium text-primary-strong md:px-6">
                          <Spinner aria-hidden="true" className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">{selectedChapterTaskProgressMsg}</span>
                          <span className="shrink-0 text-muted-foreground tabular-nums">
                            已生成 {streamContent.length.toLocaleString()} 字
                          </span>
                        </div>
                      )}
                      <div
                        className="min-h-70 max-h-[65dvh] overflow-y-auto px-3.5 py-4 text-base leading-relaxed tracking-wide whitespace-pre-wrap wrap-anywhere text-body md:min-h-110 md:max-h-170 md:px-8 md:py-6"
                      >
                        {streamContent}
                        <span className="animate-pulse text-primary">
                          ▊
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div
                      className="min-h-65 max-h-none overflow-y-visible px-4 py-3.5 tracking-wide wrap-anywhere text-body md:min-h-110 md:max-h-180 md:overflow-y-auto md:px-8 md:py-6"
                    >
                      <ChapterRichPreview
                        content={activeSubsection ? subsectionContent : streamContent}
                        chapterTitle={activeSubsection ? activeSubsection.title : (selectedChapter?.title || '')}
                        illustrationUrl={resolvePreviewIllustrationUrl(
                          activeSubsection ? subsectionContent : streamContent,
                          chapterIllustrationUrl,
                          Boolean(activeSubsection),
                        )}
                        isSubsectionMode={Boolean(activeSubsection)}
                        aiImageLoading={aiImageLoading}
                        canWriteCompany={canWriteCompany}
                        onGenerateForPlaceholder={(title) => {
                          setActiveToolDrawer('illustration');
                          void handleGenerateAiImage(title);
                        }}
                        onOpenIllustrationSettings={() => setActiveToolDrawer('illustration')}
                        onOpenAssetSlot={(slotKey) => navigateWithUnsavedGuard(buildKnowledgeJumpRoute('assets', slotKey))}
                        onOpenCompanyProfile={(sensitive) =>
                          navigateWithUnsavedGuard(buildKnowledgeJumpRoute(sensitive ? 'profile_sensitive' : 'profile'))
                        }
                      />
                    </div>
                  )}
                </Card>
              </div>
            </div>
          )}
        </>
      )}

      {/* 统一确认弹窗（覆盖目录、丢弃未保存修改、清空/重置等）：Esc 与“取消”等效，点遮罩不关闭 */}
      <AlertDialog
        open={showOverwriteConfirm}
        onOpenChange={(next) => {
          if (!next) {
            setShowOverwriteConfirm(false);
            setPendingConfirmAction(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader className="gap-2.5">
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-5 shrink-0 text-warning" />
              {confirmDialogCopy.title}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-muted-foreground">
              {overwriteMsg}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">
              {confirmDialogCopy.cancelLabel}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              size="sm"
              onClick={() => {
                const action = pendingConfirmAction;
                setShowOverwriteConfirm(false);
                setPendingConfirmAction(null);
                if (action?.type === 'save_outline') {
                  void doSaveOutline(action.nodes);
                } else if (action?.type === 'replace_structure') {
                  void commitReplaceStructureTemplate(
                    action.structureType,
                    action.tplLabel,
                    action.nodes,
                  );
                } else if (action?.type === 'replace_structure_async') {
                  void startStructureTask(action.structureType, 'replace');
                } else if (action?.type === 'switch_section') {
                  setActiveSection(action.targetSection);
                } else if (action?.type === 'switch_chapter') {
                  setPendingHighlight(null);
                  pendingEditorSelectionRef.current = null;
                  pendingSubsectionIdRef.current = null;
                  pendingTargetSubNodeIdsRef.current =
                    action.targetSubNodeIds && action.targetSubNodeIds.length > 0
                      ? { chapterId: action.chapterId, ids: action.targetSubNodeIds }
                      : null;
                  setSelectedSubsectionId(null);
                  setSubsectionContent('');
                  setSubsectionDirty(false);
                  if (action.targetSubNodeIds && action.targetSubNodeIds.length > 0) {
                    setSelectedTargetSubNodeIds(action.targetSubNodeIds);
                  }
                  setSelectedChapterId(action.chapterId);
                } else if (action?.type === 'switch_subsection') {
                  applySubsectionSelection(action.chapterId, action.subNodeId);
                } else if (action?.type === 'batch_force_regenerate') {
                  void handleBatchGenerate(true);
                } else if (action?.type === 'restore_version') {
                  void handleRestoreVersion(action.versionId, true);
                } else if (action?.type === 'restore_outline_version') {
                  void handleRestoreOutlineVersion(action.versionId, true);
                } else if (action?.type === 'apply_refine') {
                  void handleApplyExpandPreview(true);
                } else if (action?.type === 'leave_page') {
                  navigate(action.to);
                } else if (action?.type === 'clear_suggestions') {
                  void handleClearRevisions();
                } else if (action?.type === 'discard_outline' || action?.type === 'reload_outline') {
                  if (selectedProjectId) void loadOutline(selectedProjectId, true);
                } else if (action?.type === 'reset_review') {
                  void handleResetPipelineGates();
                } else if (action?.type === 'regenerate_chapter_fresh') {
                  void handleStreamGenerate(action.chapterId, { useExistingContent: false });
                } else if (action?.type === 'regenerate_subsection_fresh') {
                  void handleGenerateSubsection({ revisionInstruction: '' });
                } else if (action?.type === 'generate_outline') {
                  void doGenerateOutline({ feedback: action.feedback });
                } else {
                  void doGenerateOutline();
                }
              }}
            >
              {confirmDialogCopy.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageContainer>
  );
}
