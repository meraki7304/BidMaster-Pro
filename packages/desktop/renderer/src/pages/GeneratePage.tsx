import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  PenTool,
  Loader2,
  ListTree,
  FileText,
  AlertTriangle,
  Shield,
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
  SlidersHorizontal,
  Building2,
  Stamp,
  Table2,
} from 'lucide-react';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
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
  projectApi,
  aiImageApi,
  tasksApi,
  getApiErrorMessage,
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
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { usePreferencesStore } from '../stores/preferencesStore';
import { useResponsive } from '../hooks/useResponsive';
import StepHeader from '../components/common/StepHeader';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip, { InfoTip } from '../components/common/Tooltip';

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
];

const GEN_MODE_SHORT_LABELS: Record<string, string> = {
  A: '知识库+大纲',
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

const QUICK_REVISION_CHIPS = [
  '强化评分细则逐点响应',
  '增加 ★/▲ 参数点对点响应表',
  '补充具体实施步骤与里程碑',
  '精简通用套话、突出量化承诺',
  '扩充技术细节与篇幅',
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
    if (Array.isArray(node.score_mapping) && node.score_mapping.length > 0) {
      item.score_mapping = node.score_mapping;
    }
    if (Array.isArray(node.req_mapping) && node.req_mapping.length > 0) {
      item.req_mapping = node.req_mapping;
    }
    if (typeof node.target_words === 'number') item.target_words = node.target_words;
    return item;
  });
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

interface BatchActiveChapterItem {
  chapter_id: string;
  title: string;
  chars: number;
  phase: 'content' | 'illustration' | string;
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

function getVersionSourceMeta(source: string): { label: string; badgeClass: string } {
  switch (source) {
    case 'ai_rewrite':
      return { label: '按建议重写前备份', badgeClass: 'bm-badge-primary' };
    case 'ai_generate':
      return { label: '重新生成前备份', badgeClass: 'bm-badge-neutral' };
    case 'manual_edit':
      return { label: '手动修改前版本', badgeClass: 'bm-badge-warning' };
    case 'rollback_backup':
      return { label: '回退前自动备份', badgeClass: 'bm-badge-success' };
    default:
      return { label: source || '历史快照', badgeClass: 'bm-badge-neutral' };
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
  children,
}: {
  id: string;
  disabled?: boolean;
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

  const style: React.CSSProperties = {
    transform: transform
      ? `translate3d(${Math.round(transform.x)}px, ${Math.round(transform.y)}px, 0)`
      : undefined,
    transition,
    opacity: isDragging ? 0.65 : 1,
    position: 'relative',
    zIndex: isDragging ? 20 : undefined,
  };

  return (
    <div ref={setNodeRef} style={style}>
      {children({ attributes, listeners, isDragging })}
    </div>
  );
}

const STANDALONE_FIG_RE = /^[\[【]插图(?:位置)?[：:\s]*([^\]】]*)[\]】]$/;
const INLINE_FIG_RE = /[\[【]插图(?:位置)?[：:\s]*([^\]】]+)[\]】]/;
const SUB_HEADING_PREVIEW_RE =
  /^(?:[一二三四五六七八九十]+[、.．]\s*\S|（[一二三四五六七八九十]+）\s*\S|\d+(?:\.\d+)*[.．、\s]+\S|#{1,4}\s+\S)/;

function renderInlineRichText(text: string): React.ReactNode {
  const tokens = parseInlineRichTokens(text);
  return tokens.map((token, idx) => {
    if (token.type === 'bold') {
      return (
        <strong key={idx} style={{ color: 'var(--color-text)', fontWeight: 600 }}>
          {token.text}
        </strong>
      );
    }
    if (token.type === 'todo') {
      return (
        <span
          key={idx}
          style={{
            background: 'var(--color-warning-light)',
            color: 'var(--color-warning-hover)',
            border: '1px solid var(--color-warning-border)',
            borderRadius: '4px',
            padding: '0 4px',
            fontSize: '0.92em',
            fontWeight: 500,
          }}
        >
          {token.raw}
        </span>
      );
    }
    if (token.type === 'company_placeholder') {
      const isSensitive = token.sensitive;
      return (
        <span
          key={idx}
          title={
            isSensitive
              ? `本地敏感企业字段（${token.label}）：导出 Word/PDF 时从本地企业档案直接写入，永不入向量库或发送大模型`
              : `企业档案占位符（${token.label}）：导出 Word/PDF 时自动本地填充，技术标暗标模式下自动屏蔽`
          }
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '3px',
            background: isSensitive ? '#f5f3ff' : 'var(--color-primary-light)',
            color: isSensitive ? '#6d28d9' : 'var(--color-primary-hover)',
            border: isSensitive ? '1px solid #ddd6fe' : '1px solid var(--color-primary-border)',
            borderRadius: '5px',
            padding: '0 6px',
            margin: '0 2px',
            fontSize: '0.88em',
            fontWeight: 500,
            lineHeight: 1.55,
            verticalAlign: 'baseline',
            textIndent: 0,
          }}
        >
          {isSensitive ? <Lock size={10} style={{ flexShrink: 0 }} /> : <Building2 size={10} style={{ flexShrink: 0 }} />}
          <span>{token.label}</span>
          <code
            style={{
              fontSize: '0.88em',
              fontFamily: 'var(--font-mono)',
              opacity: 0.78,
            }}
          >
            {token.raw}
          </code>
        </span>
      );
    }
    if (token.type === 'cert_tag') {
      return (
        <span
          key={idx}
          title={
            token.sensitive
              ? `本地敏感证照贴图标签（${token.label}）：导出时自动嵌入原件并叠加防盗用水印，永不上传大模型`
              : `企业证照原件贴图标签（${token.label}）：导出时自动从证照库插图并叠加防盗用水印`
          }
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '3px',
            background: 'var(--color-teal-light)',
            color: 'var(--color-teal)',
            border: '1px solid var(--color-teal-border)',
            borderRadius: '5px',
            padding: '0 6px',
            margin: '0 2px',
            fontSize: '0.88em',
            fontWeight: 500,
            lineHeight: 1.55,
            verticalAlign: 'baseline',
            textIndent: 0,
          }}
        >
          <Stamp size={10} style={{ flexShrink: 0 }} />
          {token.sensitive && <Lock size={10} style={{ flexShrink: 0 }} />}
          <span>证照：{token.caption || token.label}</span>
          <code
            style={{
              fontSize: '0.86em',
              fontFamily: 'var(--font-mono)',
              opacity: 0.78,
            }}
          >
            {token.slotKey}
          </code>
        </span>
      );
    }
    return <span key={idx}>{token.raw}</span>;
  });
}

function ChapterRichPreview({
  content,
  chapterTitle,
  illustrationUrl,
  aiImageLoading,
  onGenerateForPlaceholder,
  onOpenIllustrationSettings,
  onOpenAssetSlot,
  onOpenCompanyProfile,
}: {
  content: string;
  chapterTitle: string;
  illustrationUrl: string;
  aiImageLoading: boolean;
  onGenerateForPlaceholder: (suggestedTitle: string) => void;
  onOpenIllustrationSettings: () => void;
  onOpenAssetSlot?: (slotKey: string) => void;
  onOpenCompanyProfile?: (sensitive?: boolean) => void;
}) {
  const lines = content.split('\n');
  const blocks: React.ReactNode[] = [];
  let tableBuf: string[][] = [];
  let figureRendered = false;

  const renderFigureSlot = (captionText: string, key: string, appendedAtEnd = false) => {
    const cleanCaption = (captionText || `${chapterTitle || '本章'}示意图`).trim();
    if (illustrationUrl) {
      return (
        <figure
          key={key}
          style={{
            margin: '16px 0',
            padding: '14px 16px',
            background: '#f8fbff',
            border: '1px solid var(--color-primary-border)',
            borderRadius: '10px',
            textAlign: 'center',
          }}
        >
          <img
            src={illustrationUrl}
            alt={cleanCaption}
            style={{
              maxWidth: '100%',
              maxHeight: '340px',
              objectFit: 'contain',
              borderRadius: '6px',
              border: '1px solid var(--color-border)',
              background: '#ffffff',
              display: 'block',
              margin: '0 auto 10px',
            }}
          />
          <figcaption
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '8px',
              flexWrap: 'wrap',
              fontSize: '12.5px',
              color: 'var(--color-text-secondary)',
            }}
          >
            <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>{cleanCaption}</span>
            <span className="bm-badge bm-badge-success">
              {appendedAtEnd ? '导出 Word/PDF 时自动附于章末' : '导出 Word/PDF 时在此处原位嵌入'}
            </span>
            <button
              type="button"
              onClick={onOpenIllustrationSettings}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
            >
              <ImageIcon size={11} /> 更换 / 调整配图
            </button>
          </figcaption>
        </figure>
      );
    }
    return (
      <div
        key={key}
        style={{
          margin: '14px 0',
          padding: '11px 14px',
          borderRadius: '8px',
          border: '1px dashed var(--color-border-strong)',
          background: 'var(--color-surface-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: '1 1 260px' }}>
          <ImageIcon size={15} color="var(--color-primary)" style={{ flexShrink: 0 }} />
          <div style={{ fontSize: '12.5px', lineHeight: 1.5, color: 'var(--color-text-body)' }}>
            <strong>建议配图位置：</strong>《{cleanCaption}》
            <span style={{ color: 'var(--color-text-muted)', marginLeft: '6px' }}>
              （未生成配图时，导出 Word/PDF 会自动忽略此提示）
            </span>
          </div>
        </div>
        <button
          type="button"
          disabled={aiImageLoading}
          onClick={() => onGenerateForPlaceholder(cleanCaption)}
          className="bm-btn bm-btn-soft bm-btn-sm"
          style={{ height: '26px', padding: '0 10px', fontSize: '12px', flexShrink: 0 }}
        >
          {aiImageLoading ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
          <span>{aiImageLoading ? '生成配图中...' : '生成此配图'}</span>
        </button>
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
      <div
        key={keyPrefix}
        className="bm-table-wrap"
        style={{ margin: '12px 0', overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}
      >
        <table className="bm-table" style={{ fontSize: '12.5px' }}>
          <thead>
            <tr>
              {header.map((cell, ci) => (
                <th key={ci}>{renderInlineRichText(cell)}</th>
              ))}
            </tr>
          </thead>
          {bodyRows.length > 0 && (
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri}>
                  {header.map((_, ci) => (
                    <td key={ci}>{renderInlineRichText(row[ci] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          )}
        </table>
      </div>,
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
          key={`cert-${idx}`}
          style={{
            margin: '12px 0',
            padding: '11px 14px',
            borderRadius: '8px',
            border: '1px solid var(--color-teal-border)',
            background: 'var(--color-teal-light)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '9px', minWidth: 0, flex: '1 1 280px' }}>
            <Stamp size={16} color="var(--color-teal)" style={{ flexShrink: 0 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '13px' }}>
                <strong style={{ color: 'var(--color-text)' }}>
                  证照原件贴图位：{standaloneCert.caption || standaloneCert.label}
                </strong>
                <code
                  style={{
                    fontSize: '11.5px',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    background: '#ffffff',
                    border: '1px solid var(--color-teal-border)',
                    color: 'var(--color-teal)',
                    fontFamily: 'var(--font-mono)',
                    wordBreak: 'break-all',
                  }}
                >
                  {standaloneCert.raw}
                </code>
                {standaloneCert.sensitive && (
                  <span
                    className="bm-badge"
                    style={{
                      background: '#f5f3ff',
                      color: '#6d28d9',
                      border: '1px solid #ddd6fe',
                    }}
                  >
                    <Lock size={10} />
                    <span>本地敏感原件</span>
                  </span>
                )}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                导出 Word/PDF 时将从企业证照库自动居中贴图并叠加防盗用水印（技术标暗标模式下自动屏蔽）
              </div>
            </div>
          </div>
          {onOpenAssetSlot && (
            <button
              type="button"
              onClick={() => onOpenAssetSlot(standaloneCert.slotKey)}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ height: '26px', padding: '0 10px', fontSize: '12px', flexShrink: 0 }}
            >
              <span>查看 / 上传该证照</span>
              <ArrowRight size={11} />
            </button>
          )}
        </div>,
      );
      return;
    }

    if (matchStandaloneShareholdersTableLine(trimmed)) {
      blocks.push(
        <div
          key={`sh-tbl-${idx}`}
          style={{
            margin: '12px 0',
            padding: '11px 14px',
            borderRadius: '8px',
            border: '1px solid #ddd6fe',
            background: '#f5f3ff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '9px', minWidth: 0, flex: '1 1 280px' }}>
            <Table2 size={16} color="#6d28d9" style={{ flexShrink: 0 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '13px' }}>
                <strong style={{ color: 'var(--color-text)' }}>股东名单及出资结构表</strong>
                <code
                  style={{
                    fontSize: '11.5px',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    background: '#ffffff',
                    border: '1px solid #ddd6fe',
                    color: '#6d28d9',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  {'{{shareholders.table}}'}
                </code>
                <span
                  className="bm-badge"
                  style={{
                    background: '#ffffff',
                    color: '#6d28d9',
                    border: '1px solid #ddd6fe',
                  }}
                >
                  <Lock size={10} />
                  <span>本地直出 Word 表格 · 不传 AI</span>
                </span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                导出时直接从本地企业档案生成标准股东信息表格（暗标模式下自动屏蔽）
              </div>
            </div>
          </div>
          {onOpenCompanyProfile && (
            <button
              type="button"
              onClick={() => onOpenCompanyProfile(true)}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ height: '26px', padding: '0 10px', fontSize: '12px', flexShrink: 0 }}
            >
              <span>维护股东名单</span>
              <ArrowRight size={11} />
            </button>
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
          key={`h-${idx}`}
          style={{
            marginTop: isMajor ? '18px' : '12px',
            marginBottom: '6px',
            fontSize: isMajor ? '15px' : '14px',
            fontWeight: 700,
            color: 'var(--color-text)',
            lineHeight: 1.45,
          }}
        >
          {renderInlineRichText(cleanHeading)}
        </div>,
      );
    } else {
      blocks.push(
        <p
          key={`p-${idx}`}
          style={{
            margin: '0 0 8px 0',
            textIndent: /^[-*•]/.test(displayLine) || /^(?:图|表)\d/.test(displayLine) ? 0 : '2em',
            textAlign: /^(?:图|表)\d/.test(displayLine) ? 'center' : 'left',
            fontSize: /^(?:图|表)\d/.test(displayLine) ? '12.5px' : '14px',
            color: /^(?:图|表)\d/.test(displayLine) ? 'var(--color-text-secondary)' : 'var(--color-text-body)',
            lineHeight: 1.8,
          }}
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

  if (illustrationUrl && !figureRendered) {
    blocks.push(renderFigureSlot(`${chapterTitle || '本章'}示意图`, 'fig-end', true));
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

/** 递归确保大纲节点均具备唯一 id 与规范的 children/level，避免持久化回载后 id 缺失导致编辑冲突 */
function normalizeOutlineNodes(
  rawNodes: OutlineNode[],
  prefix: string = 'node',
  depth: number = 1,
): OutlineNode[] {
  const seenIds = new Set<string>();
  const walk = (list: OutlineNode[], level: number, pathPrefix: string): OutlineNode[] => {
    return list.map((node, idx) => {
      const candidate = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : '';
      let safeId = candidate;
      if (!safeId || seenIds.has(safeId)) {
        safeId = `${pathPrefix}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      }
      seenIds.add(safeId);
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

function parseCoverageRate(coverage: Record<string, unknown> | null): number | null {
  if (!coverage) return null;
  const cData =
    coverage.data && typeof coverage.data === 'object' && !Array.isArray(coverage.data)
      ? (coverage.data as Record<string, unknown>)
      : coverage;
  if (cData.coverage_rate === undefined || cData.coverage_rate === null) return null;
  const num = parseFloat(String(cData.coverage_rate).replace('%', ''));
  return Number.isFinite(num) ? num : null;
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
  suggestion: string;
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
  onAddSectionToOutline: (title: string, scoreItem: string) => Promise<void>;
  onAddAllUncovered: (items: Array<{ title: string; scoreItem: string }>) => Promise<void>;
  onRecheck?: () => void;
  rechecking?: boolean;
}) {
  const cData: Record<string, unknown> =
    scoreCoverage?.data && typeof scoreCoverage.data === 'object' && !Array.isArray(scoreCoverage.data)
      ? (scoreCoverage.data as Record<string, unknown>)
      : scoreCoverage;

  const existingTitles = collectOutlineTitles(outlineNodes);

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
      item.score !== undefined && item.score !== null && String(item.score) !== ''
        ? String(item.score)
        : '0',
    criteria: pickString(item, 'criteria', 'full_score_criteria', 'scoring_criteria', 'description'),
    matched_section: '',
    suggested_section: pickString(item, 'suggested_section'),
    suggestion: pickString(item, 'suggestion'),
  }));

  let coveredRows: CoverageRow[] = coveredRaw.map((item, idx) => ({
    key: `cov-${idx}`,
    covered: true,
    category: pickString(item, 'category', 'type'),
    score_item: pickString(item, 'score_item', 'item', 'name') || `评分项 ${idx + 1}`,
    score:
      item.score !== undefined && item.score !== null && String(item.score) !== ''
        ? String(item.score)
        : '0',
    criteria: pickString(item, 'criteria', 'full_score_criteria', 'scoring_criteria', 'description'),
    matched_section: pickString(item, 'matched_section', 'section'),
    suggested_section: '',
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

  const coverageRateNum = parseFloat(String(cData.coverage_rate ?? '0').replace('%', '')) || 0;
  const coveredScore = parseFloat(String(cData.covered_score ?? 0)) || 0;
  const totalScore = parseFloat(String(cData.total_score ?? 0)) || 0;
  const missingScore = Math.max(0, Number((totalScore - coveredScore).toFixed(1)));
  const coveredItemsCount = coveredRows.length || Number(cData.covered_items ?? 0);
  const uncoveredItemsCount = uncoveredRows.length || Number(cData.uncovered_items ?? 0);
  const totalItemsCount =
    allRows.length || Number(cData.total_items ?? coveredItemsCount + uncoveredItemsCount);

  const rateColor = coverageRateNum >= 90 ? '#059669' : coverageRateNum >= 70 ? '#d97706' : '#dc2626';

  const pendingToAdd = uncoveredRows.filter((row) => {
    const targetTitle = (row.suggested_section || row.score_item).trim().toLowerCase();
    return targetTitle !== '' && !existingTitles.has(targetTitle);
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {/* 单行紧凑覆盖摘要条（替代 4 张大型 KPI 卡片，默认折叠逐项对照表） */}
      <div
        style={{
          padding: '12px 16px',
          borderRadius: '10px',
          background: 'var(--color-surface-subtle)',
          border: '1px solid var(--color-border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontSize: '12.5px' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <Target size={15} color="var(--color-success)" style={{ flexShrink: 0 }} />
            <strong style={{ fontSize: '13px', color: 'var(--color-text)' }}>评分项漏项核对</strong>
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ color: 'var(--color-text-secondary)' }}>覆盖率</span>
            <strong style={{ fontSize: '15px', color: rateColor, fontVariantNumeric: 'tabular-nums' }}>
              {String(cData.coverage_rate ?? '0').replace('%', '')}%
            </strong>
            <div
              style={{
                width: '64px',
                height: '6px',
                background: 'var(--color-surface-muted)',
                borderRadius: '999px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.min(100, Math.max(0, coverageRateNum))}%`,
                  height: '100%',
                  background: rateColor,
                  borderRadius: '999px',
                  transition: 'width 0.35s ease',
                }}
              />
            </div>
            <span
              className={`bm-badge ${
                coverageRateNum >= 90
                  ? 'bm-badge-success'
                  : coverageRateNum >= 70
                    ? 'bm-badge-warning'
                    : 'bm-badge-danger'
              }`}
              style={{ height: '20px', fontSize: '11px' }}
            >
              {coverageRateNum >= 90 ? '良好' : coverageRateNum >= 70 ? '待补齐' : '漏分风险'}
            </span>
          </div>

          <span style={{ color: 'var(--color-text-body)', fontVariantNumeric: 'tabular-nums' }}>
            已承接 <strong>{coveredScore}</strong> / {totalScore} 分
            {missingScore > 0 && (
              <span style={{ color: 'var(--color-danger)', marginLeft: '6px', fontWeight: 500 }}>
                （缺漏 {missingScore} 分）
              </span>
            )}
          </span>

          <span style={{ color: 'var(--color-text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
            已覆盖 <strong style={{ color: 'var(--color-success)' }}>{coveredItemsCount}</strong> / {totalItemsCount} 项
            {uncoveredItemsCount > 0 && (
              <span style={{ color: 'var(--color-danger)', marginLeft: '6px', fontWeight: 600 }}>
                · 未覆盖 {uncoveredItemsCount} 项
              </span>
            )}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {uncoveredRows.length > 0 && (
            <Tooltip
              title="一键新增缺漏评分章节"
              content="不会覆盖或删除您现有的目录，仅将未覆盖的评分项作为新章节追加到目录末尾并自动保存。"
            >
              <button
                type="button"
                onClick={() => {
                  const items = pendingToAdd.map((r) => ({
                    title: (r.suggested_section || r.score_item).trim(),
                    scoreItem: r.score_item,
                  }));
                  void onAddAllUncovered(items);
                }}
                disabled={syncing || pendingToAdd.length === 0}
                className={`bm-btn bm-btn-sm ${
                  pendingToAdd.length === 0 ? 'bm-btn-secondary' : 'bm-btn-primary'
                }`}
              >
                {syncing ? <Loader2 size={13} className="animate-spin" /> : <Plus size={14} />}
                {syncing
                  ? '正在新增并重算...'
                  : pendingToAdd.length === 0
                    ? '缺漏已全部加入目录'
                    : `一键新增 ${pendingToAdd.length} 个缺漏章节`}
              </button>
            </Tooltip>
          )}
          <button
            type="button"
            onClick={() => setShowTable((prev) => !prev)}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            {showTable ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>
              {showTable ? '收起逐项对照表' : `展开逐项对照表 (${allRows.length}项)`}
            </span>
          </button>
          {onRecheck && (
            <button
              type="button"
              onClick={onRecheck}
              disabled={rechecking || syncing}
              className="bm-btn bm-btn-ghost bm-btn-sm"
              title="重新对照招标评分表核查目录漏项"
            >
              <RefreshCw size={12} className={rechecking ? 'animate-spin' : ''} />
              <span>{rechecking ? '核对中...' : '重新核对'}</span>
            </button>
          )}
        </div>
      </div>

      {/* 实时补齐反馈条 */}
      {feedbackMsg && (
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', padding: '9px 14px' }}>
          <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
          <span>{feedbackMsg}</span>
        </div>
      )}

      {/* 展开后显示筛选栏与评分细则 ↔ 投标大纲逐项对照表 */}
      {showTable && (
        <>
          <div className="bm-toolbar">
            <div
              className="bm-segmented bm-scroll-tabs"
              role="tablist"
              aria-label="评分覆盖筛选"
              style={{ maxWidth: '100%' }}
            >
              {(
                [
                  { key: 'all' as const, label: '全部', count: allRows.length },
                  { key: 'uncovered' as const, label: '未覆盖·预警', count: uncoveredRows.length },
                  { key: 'covered' as const, label: '已覆盖', count: coveredRows.length },
                ]
              ).map((btn) => (
                <button
                  key={btn.key}
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === btn.key}
                  onClick={() => setFilter(btn.key)}
                  className={`bm-segmented-item ${effectiveFilter === btn.key ? 'is-active' : ''}`}
                >
                  <span>{btn.label}</span>
                  <span
                    className="bm-tab-count"
                    style={
                      btn.key === 'uncovered' && btn.count > 0 && effectiveFilter !== 'uncovered'
                        ? { background: 'var(--color-danger-light)', color: 'var(--color-danger)' }
                        : undefined
                    }
                  >
                    {btn.count}
                  </span>
                </button>
              ))}
            </div>
          </div>

      {/* 评分细则 ↔ 投标大纲逐项对照表 */}
      {filteredRows.length > 0 ? (
        <div
          className="bm-table-wrap"
          style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}
        >
          <table className="bm-table">
            <thead>
              <tr>
                <th style={{ width: '92px' }}>状态</th>
                <th style={{ width: '88px' }}>类别</th>
                <th style={{ width: '170px' }}>评分项名称</th>
                <th style={{ width: '74px' }}>分值</th>
                <th>评分标准要求</th>
                <th style={{ width: '220px' }}>对应大纲章节 / 建议补充章节</th>
                <th style={{ width: '124px', textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((row) => {
                const targetTitle = (row.suggested_section || row.score_item).trim();
                const alreadyInOutline = !row.covered && existingTitles.has(targetTitle.toLowerCase());

                return (
                  <tr
                    key={row.key}
                    style={row.covered ? undefined : { background: '#fffafa' }}
                  >
                    <td style={{ verticalAlign: 'top' }}>
                      {row.covered ? (
                        <span className="bm-badge bm-badge-success">
                          <CheckCircle2 size={11} /> 已覆盖
                        </span>
                      ) : (
                        <span className="bm-badge bm-badge-danger">
                          <AlertTriangle size={11} /> 未覆盖
                        </span>
                      )}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      {row.category ? (
                        <span className="bm-badge bm-badge-neutral">{row.category}</span>
                      ) : (
                        <span style={{ color: 'var(--color-text-muted)' }}>-</span>
                      )}
                    </td>
                    <td style={{ fontWeight: 600, color: 'var(--color-text)', lineHeight: 1.5, verticalAlign: 'top' }}>
                      {row.score_item}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {row.score === '-' ? '-' : `${row.score}分`}
                      </span>
                    </td>
                    <td style={{ color: 'var(--color-text-secondary)', lineHeight: 1.55, verticalAlign: 'top', fontSize: '12.5px' }}>
                      {row.criteria || <span style={{ color: 'var(--color-text-muted)' }}>-</span>}
                    </td>
                    <td style={{ verticalAlign: 'top', lineHeight: 1.5 }}>
                      {row.covered ? (
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 9px',
                            borderRadius: '6px',
                            background: 'var(--color-surface-subtle)',
                            color: 'var(--color-text)',
                            border: '1px solid var(--color-border)',
                            fontSize: '12px',
                            fontWeight: 500,
                          }}
                        >
                          {row.matched_section || '已匹配大纲章节'}
                        </span>
                      ) : (
                        <div>
                          <div style={{ color: 'var(--color-warning-hover)', fontWeight: 600, fontSize: '12.5px' }}>
                            建议章节：{targetTitle}
                          </div>
                          {row.suggestion && (
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                              {row.suggestion}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td style={{ verticalAlign: 'top', textAlign: 'center' }}>
                      {row.covered ? (
                        <span style={{ fontSize: '12px', color: 'var(--color-success)', fontWeight: 500 }}>已覆盖</span>
                      ) : alreadyInOutline ? (
                        <span className="bm-badge bm-badge-success">
                          <Check size={11} /> 已在大纲中
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={syncing || !targetTitle}
                          onClick={() => void onAddSectionToOutline(targetTitle, row.score_item)}
                          className="bm-btn bm-btn-soft bm-btn-sm"
                          style={{ height: '28px', padding: '0 9px' }}
                        >
                          <Plus size={12} /> 新增此章
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div
          className="bm-empty"
          style={{
            background: 'var(--color-surface-subtle)',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            padding: '28px 20px',
          }}
        >
          <span style={{ fontSize: '13px' }}>
            {effectiveFilter === 'uncovered' ? '当前目录已覆盖全部评分项，暂无漏分风险。' : '当前筛选条件下无数据'}
          </span>
        </div>
      )}
        </>
      )}
    </div>
  );
}

export default function GeneratePage() {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const requestedDrawer = searchParams.get('drawer');
  const { currentProjectId, projects, refreshProjects } = useAppStore();
  const selectedProjectId = currentProjectId || '';
  const currentProjectWorkflow = useMemo<ProjectWorkflow | null>(
    () => projects.find((p) => p.id === selectedProjectId)?.workflow || null,
    [projects, selectedProjectId],
  );
  const [activeSection, setActiveSection] = useState<'outline' | 'generate' | 'gate'>(() =>
    requestedTab === 'generate' || requestedDrawer === 'supplement'
      ? 'generate'
      : requestedTab === 'gate'
        ? 'gate'
        : 'outline',
  );
  const [error, setError] = useState<string>('');

  // Tab 1: Outline & Template Library & Live Score Coverage
  const [loading, setLoading] = useState(false);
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
  const [outlineSaving, setOutlineSaving] = useState(false);
  const [outlineSaveMsg, setOutlineSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [editingNode, setEditingNode] = useState<string | null>(null);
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
  const [pendingConfirmAction, setPendingConfirmAction] = useState<
    | { type: 'generate_outline'; feedback?: string }
    | { type: 'save_outline'; nodes: OutlineNode[] }
    | { type: 'replace_structure'; structureType: string; tplLabel: string; nodes: OutlineNode[] }
    | { type: 'replace_structure_async'; structureType: string; tplLabel: string }
    | { type: 'switch_section'; targetSection: 'outline' | 'generate' | 'gate' }
    | { type: 'switch_chapter'; chapterId: string }
    | { type: 'batch_force_regenerate' }
    | null
  >(null);
  const [hasSavedOutline, setHasSavedOutline] = useState(false);
  const [outlineCoverageStale, setOutlineCoverageStale] = useState(false);
  const [showRegenBar, setShowRegenBar] = useState(false);
  const [outlineFeedback, setOutlineFeedback] = useState<string>('');
  const [outlineRewriteRunning, setOutlineRewriteRunning] = useState<boolean>(false);
  const outlineBottomAddRef = useRef<HTMLButtonElement | null>(null);
  const chapterNodeIdMapRef = useRef<Record<string, string>>({});
  const savedOutlineNodeIdByTitleRef = useRef<Record<string, string>>({});

  // Live Score Coverage inside Tab 1
  const [scoreCoverage, setScoreCoverage] = useState<Record<string, unknown> | null>(null);
  const [coverageStatus, setCoverageStatus] = useState<'idle' | 'loading' | 'ready' | 'no_matrix' | 'error'>('idle');
  const [coverageInfoMsg, setCoverageInfoMsg] = useState<string>('');
  const [coverageSyncing, setCoverageSyncing] = useState(false);
  const [coverageFeedbackMsg, setCoverageFeedbackMsg] = useState<string>('');
  const coverageSeqRef = useRef(0);

  // Tab 2: Master-Detail Chapter Writing & Revision Workbench
  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersError, setChaptersError] = useState<string>('');
  const chaptersReqSeqRef = useRef(0);
  const [selectedChapterId, setSelectedChapterId] = useState<string>('');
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
  const [activeToolDrawer, setActiveToolDrawer] = useState<
    'none' | 'hints' | 'supplement' | 'revision' | 'expand' | 'illustration' | 'versions'
  >(() => (requestedDrawer === 'supplement' ? 'supplement' : 'none'));
  const [showPlaceholderMenu, setShowPlaceholderMenu] = useState(false);
  const [placeholderMenuTab, setPlaceholderMenuTab] = useState<'company' | 'cert'>('company');
  const placeholderMenuRef = useRef<HTMLDivElement | null>(null);
  const [showBatchSettings, setShowBatchSettings] = useState(false);
  const [chapterSidebarCollapsed, setChapterSidebarCollapsed] = useState(false);
  const [mobileChapterDrawerOpen, setMobileChapterDrawerOpen] = useState(false);
  const [collapsedOutlineIds, setCollapsedOutlineIds] = useState<Record<string, boolean>>({});
  const outlineSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // AI 扩写 / 润色 / 精简 / 量化
  const [expandMode, setExpandMode] = useState<'expand' | 'polish' | 'condense' | 'quantify'>('expand');
  const [expandInstruction, setExpandInstruction] = useState('');
  const [expandTargetWords, setExpandTargetWords] = useState('');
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
        mode?: 'expand' | 'polish' | 'condense' | 'quantify';
      }
    >
  >({});
  const [chapterLint, setChapterLint] = useState<Record<string, unknown> | null>(null);

  // 全流程自动生成（流水线）
  const [showPipelinePanel, setShowPipelinePanel] = useState(false);
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineSkipGates, setPipelineSkipGates] = useState(true);
  const [pipelineProgress, setPipelineProgress] = useState<{ progress: number; message: string; status: string } | null>(null);
  const [pipelineGates, setPipelineGates] = useState<GateInfo[]>([]);
  const [pipelineGateNotes, setPipelineGateNotes] = useState<Record<string, string>>({});
  const [pipelineResumeStage, setPipelineResumeStage] = useState<string | null>(null);
  const [pipelineMsg, setPipelineMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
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
    mode?: 'expand' | 'polish' | 'condense' | 'quantify';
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
  const [aiImageHistoryByChapter, setAiImageHistoryByChapter] = useState<
    Record<string, Array<{ prompt: string; url: string; timestamp: number }>>
  >({});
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
        : '未配置配图模型';
    const selectedProviderInfo = aiImageProvider
      ? aiImageProviders.find((p) => p.id === aiImageProvider) || null
      : null;
    const effectiveConfigured = aiImageProvider
      ? Boolean(selectedProviderInfo?.configured)
      : Boolean(aiImageActiveBinding?.provider_id && aiImageActiveBinding?.configured);
    return { activeSummary, selectedProviderInfo, effectiveConfigured };
  }, [aiImageActiveBinding, aiImageProvider, aiImageProviders]);

  // Secondary Gate Review
  const [gates, setGates] = useState<GateInfo[]>([]);

  const sectionScoreMap = useMemo(() => buildSectionScoreMap(scoreCoverage), [scoreCoverage]);
  const liveCoverageRate = useMemo(() => parseCoverageRate(scoreCoverage), [scoreCoverage]);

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

  const loadGates = useCallback(async (projectId: string) => {
    if (!projectId) return;
    const reqSeq = projectSeqRef.current;
    try {
      const res = await projectApi.listGates(projectId);
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      setGates(res.data.gates || []);
    } catch (e) {
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      console.error('加载闸门信息失败', e);
    }
  }, []);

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
      // 若流水线闸门尚未初始化则回退项目闸门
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

  const syncSavedOutlineNodeMap = useCallback((nodes: OutlineNode[]) => {
    const byTitle: Record<string, string> = {};
    for (const node of nodes) {
      const t = (node.title || '').trim();
      const nid = (node.id || '').trim();
      if (t && nid && !byTitle[t]) {
        byTitle[t] = nid;
      }
    }
    savedOutlineNodeIdByTitleRef.current = byTitle;
  }, []);

  const refreshChapterNodeIdMap = useCallback(async (projectId: string, expectedSeq: number) => {
    if (!projectId) return;
    try {
      const res = await generateApi.getOutline(projectId);
      if (expectedSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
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
          const nid = typeof meta?.node_id === 'string' ? meta.node_id.trim() : '';
          if (nid) nextMap[cid] = nid;
        }
        chapterNodeIdMapRef.current = nextMap;
      }
    } catch {
      // 忽略静默元信息刷新失败
    }
  }, []);

  const evaluateCoverage = useCallback(
    async (
      projectId: string,
      nodes?: OutlineNode[],
      autoSave: boolean = false,
      silentNoMatrix: boolean = true,
      throwOnError: boolean = false,
    ): Promise<Record<string, unknown> | null> => {
      if (!projectId) return null;
      const projSeq = projectSeqRef.current;
      const reqSeq = ++coverageSeqRef.current;
      setCoverageStatus('loading');
      setCoverageInfoMsg('');
      try {
        const res = await generateApi.evaluateScoreCoverage(
          projectId,
          nodes && nodes.length > 0 ? nodes : undefined,
          autoSave,
        );
        if (
          reqSeq !== coverageSeqRef.current ||
          projSeq !== projectSeqRef.current ||
          selectedProjectIdRef.current !== projectId
        ) {
          return null;
        }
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
        const msg = getApiErrorMessage(e, '覆盖率诊断失败');
        const isMissingMatrix =
          msg.includes('评分矩阵') ||
          msg.includes('评分细则') ||
          msg.includes('招标解读') ||
          msg.includes('400');
        if (isMissingMatrix && silentNoMatrix) {
          setScoreCoverage(null);
          setCoverageStatus('no_matrix');
          setCoverageInfoMsg(
            '当前项目尚未在「Step 1 招标解读」中提取到评分细则，完成解读后将自动对照大纲诊断评分覆盖率。',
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
    [],
  );

  const processOutlineResult = useCallback(
    (
      projectId: string,
      data: Record<string, unknown> | null,
      triggerCoverage: boolean = true,
      expectedSeq?: number,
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
      if (Array.isArray(outline)) {
        parsedNodes = normalizeOutlineNodes(outline as OutlineNode[], 'ol');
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
          parsedNodes = normalizeOutlineNodes(assignScoreMapping(rawNodes), 'ol');
        } else {
          parsedNodes = normalizeOutlineNodes(rawNodes, 'ol');
        }
      }

      setOutlineNodes(parsedNodes);
      setOutlineDirty(false);
      setOutlineCoverageStale(false);
      if (parsedNodes.length > 0) {
        setHasSavedOutline(true);
        syncSavedOutlineNodeMap(parsedNodes);
      }
      void loadChapters(projectId);
      if (triggerCoverage) {
        void evaluateCoverage(projectId, parsedNodes, false, true);
      }
      setLoading(false);
    },
    [loadChapters, evaluateCoverage, syncSavedOutlineNodeMap],
  );

  const loadOutline = useCallback(
    async (projectId: string, notifyIfEmpty: boolean = false) => {
      if (!projectId) return;
      const reqSeq = projectSeqRef.current;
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
            const nid = typeof meta?.node_id === 'string' ? meta.node_id.trim() : '';
            if (nid) nextMap[cid] = nid;
          }
          chapterNodeIdMapRef.current = nextMap;
        } else {
          chapterNodeIdMapRef.current = {};
        }
        if (res.data?.has_outline && res.data.outline) {
          setHasSavedOutline(true);
          if (res.data.mode) setOutlineMode(res.data.mode);
          processOutlineResult(
            projectId,
            { outline: res.data.outline, mode: res.data.mode || 'aligned' },
            true,
            reqSeq,
          );
        } else {
          setHasSavedOutline(false);
          if (notifyIfEmpty) {
            setOutlineSaveMsg({ type: 'error', text: '当前项目暂无已保存的大纲，请点击「AI 生成大纲」或手动添加章节' });
            setTimeout(() => {
              if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
            }, 4000);
          }
          // 尚无大纲时也静默探测是否有评分细则，便于用户直接查看待覆盖得分点或友好提示
          void evaluateCoverage(projectId, [], false, true);
        }
      } catch (e) {
        if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
        console.error('加载已保存大纲失败', e);
        if (notifyIfEmpty) {
          setError(getApiErrorMessage(e, '重新加载已存大纲失败'));
        }
      }
    },
    [processOutlineResult, evaluateCoverage],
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
        setChapterSupplement(ch?.supplement || '');
        setChapterHints(ch?.chapter_hints || null);
        setChapterHasIllustration(Boolean(ch?.has_illustration || illUrl));
        setChapterIllustrationUrl(illUrl);
        setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
        setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
        setSupplementDirty(false);
      } catch {
        // 静默刷新失败不打断用户当前操作
      }
    },
    [],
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
      setOutlineRewriteRunning(isRewriteTask);
      setError('');
      setGeneratingProgress(
        initialTask?.progress_message ||
          (isRewriteTask
            ? '正在按修改意见重写标书大纲，请耐心等待（约 1-3 分钟）...'
            : '大纲生成中，请耐心等待（约 1-3 分钟）...'),
      );
      useTaskStore.getState().notifyTaskStarted({
        task_id: taskId,
        task_type: 'outline_gen',
        project_id: projectId,
        status: initialTask?.status || 'running',
        progress: initialTask?.progress ?? 0.1,
        progress_message:
          initialTask?.progress_message ||
          (isRewriteTask ? '正在按修改意见重写标书大纲...' : '正在生成标书大纲...'),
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
                    (isRewriteTask ? '按意见重写大纲失败，请重试' : '大纲生成结果为空，请重试'),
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

              processOutlineResult(projectId, result, true, reqSeq);
              void refreshChapterNodeIdMap(projectId, reqSeq);
              void loadGates(projectId);
              void loadPipelineGates(projectId);
              void refreshProjects().catch(() => undefined);

              if (wasRewrite) {
                setOutlineFeedback('');
              }
              setOutlineSaveMsg({
                type: 'success',
                text: wasRewrite
                  ? `已按修改意见重写大纲并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}，评分覆盖率已自动刷新`
                  : `已重新生成标书大纲并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`,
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
                      ? '按意见重写大纲已取消'
                      : '大纲生成已取消'
                    : isRewriteTask
                      ? '按意见重写大纲失败'
                      : '大纲生成失败'),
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
                task.progress_message || (isRewriteTask ? '正在按意见重写大纲...' : '大纲生成中...');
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
            ? '按意见重写大纲超时，请稍后刷新查看结果'
            : '大纲生成超时，请稍后刷新查看结果',
        );
      } finally {
        if (!isStale()) {
          setLoading(false);
          setOutlineRewriteRunning(false);
        }
      }
    },
    [processOutlineResult, refreshChapterNodeIdMap, loadGates, loadPipelineGates, refreshProjects],
  );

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
              await loadGates(projectId);
              if (isStale()) return;
              void refreshProjects().catch(() => undefined);
              return;
            }
            if (t.status === 'failed' || t.status === 'cancelled') {
              useTaskStore.getState().markTaskConsumed(taskId);
              setPipelineMsg({ type: 'error', text: t.error || '智能流水线执行失败' });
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
        }
      }
    },
    [loadPipelineGates, loadOutline, loadChapters, loadGates, refreshProjects, refreshSelectedChapterContent],
  );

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
                setError('批量生成已停止，已完成章节已自动保留。再次点击「一键生成未完成章节」将继续生成剩余章节。');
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
      } finally {
        if (!isStale()) {
          // 超时退出循环但未进入终态时保持提示
        }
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
        message: String(initialTask?.progress_message || `正在生成「${tplLabel}」并自动同步大纲...`),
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
              void loadGates(projectId);
              void loadPipelineGates(projectId);
              void refreshProjects().catch(() => undefined);

              const finalLabel = r.structure_label || curLabel;
              const msg =
                r.apply_mode === 'replace'
                  ? `已使用「${finalLabel}」目录骨架替换大纲并自动保存（共 ${r.total_chapters ?? 0} 章）`
                  : (r.added_count ?? 0) > 0
                    ? `已从「${finalLabel}」目录库追加 ${r.added_count} 个章节并自动保存，评分覆盖率已刷新`
                    : `「${finalLabel}」目录中的章节均已在大纲中，无需重复追加`;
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
      } finally {
        if (!isStale()) {
          // 保持当前状态
        }
      }
    },
    [loadOutline, loadChapters, refreshChapterNodeIdMap, loadGates, loadPipelineGates, refreshProjects],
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
      const taskMode = String(initMeta.mode || initMeta.action || 'expand') as
        | 'expand'
        | 'polish'
        | 'condense'
        | 'quantify';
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
                setActiveToolDrawer('expand');
              } else {
                setChapterSaveMsg({
                  type: 'success',
                  text: '后台 AI 章节精修已完成，切回对应章节即可直接查看精修对比预览！',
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
      } finally {
        if (!isStale()) {
          // 保持当前状态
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

              // 无论用户当前停留在哪一章，若后端未完成绑定落盘则兜底调用落盘接口，杜绝跨章漏绑
              if (!boundOk && imageUrl && projectId && chapterId) {
                try {
                  await generateApi.saveChapterIllustration(projectId, chapterId, {
                    image_url: inner.image_url || inner.url,
                    base64: inner.base64,
                  });
                  boundOk = true;
                } catch {
                  // 忽略兜底落盘异常，保留前端预览
                }
                if (isStale()) return;
              }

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
                setChapterSaveMsg({
                  type: 'success',
                  text: boundOk
                    ? 'AI 配图生成完成并已自动绑定到当前章节（导出 Word/PDF 时自动嵌入）'
                    : 'AI 配图生成完成',
                });
                setTimeout(() => {
                  if (projectSeqRef.current === reqSeq) setChapterSaveMsg(null);
                }, 4000);
              } else {
                setChapterSaveMsg({
                  type: 'success',
                  text: boundOk
                    ? '后台章节 AI 配图已生成完成并自动绑定，切回对应章节即可预览！'
                    : '后台章节 AI 配图已生成完成，切回对应章节即可查看！',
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
      } finally {
        if (!isStale()) {
          // 保持状态由终态分支清理
        }
      }
    },
    [
      loadChapters,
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
      setContentDirty(false);
      setManualEditMode(false);
      setActiveToolDrawer((prev) => (prev === 'versions' ? 'none' : prev));
      setPreviewVersionId(null);
      setChapterSaveMsg(null);
      setExpandLoading(false);
      setExpandApplying(false);
      setExpandPreview(null);
      setExpandSelectionRange(null);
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
        onChunk: (chunk: string) => {
          if (controller.signal.aborted || isChapterStale()) return;
          receivedContent += chunk;
          setStreamContent((prev) => prev + chunk);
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

      const syncChapterMetadata = async (restoreContentIfEmpty: boolean = false) => {
        if (activeSseChapterIdRef.current === reqChapterId || isChapterStale()) return;
        try {
          const detailRes = await generateApi.getChapterContent(projectId, reqChapterId);
          if (activeSseChapterIdRef.current === reqChapterId || isChapterStale()) return;
          const ch = detailRes.data?.chapter;
          if (ch) {
            if (restoreContentIfEmpty && !receivedContent.trim()) {
              setStreamContent(ch.content || '');
              setContentDirty(false);
            }
            if (options.supplement === undefined || succeeded) {
              setChapterSupplement(ch.supplement || '');
            }
            setChapterHints(ch.chapter_hints || null);
            setRevisionHistory(Array.isArray(ch.revision_history) ? ch.revision_history : []);
            setChapterVersions(Array.isArray(ch.versions) ? ch.versions : []);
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
        // 若是重连且后端刚好在连接前已完成（receivedContent 为空），回载已存正文
        await syncChapterMetadata(!receivedContent.trim());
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
        const activePipeline = activeList.find((t) => t.task_type === 'multi_agent_pipeline');
        const activeBatch = activeList.find((t) => t.task_type === 'batch_chapter_gen');
        const activeChapters = activeList.filter((t) => t.task_type === 'chapter_gen');
        const activeExpand = activeList.find((t) => t.task_type === 'chapter_expand');
        const activeChapterImages = activeList.filter((t) => t.task_type === 'chapter_image_gen');

        let shouldSyncWorkflow = false;

        // 1) 大纲生成任务恢复 / 终态错误回显
        if (activeOutline) {
          if (!requestedTab && !activeBatch && activeChapters.length === 0) {
            setActiveSection('outline');
          }
          void pollOutlineTask(projectId, activeOutline.task_id, reqSeq, activeOutline);
        } else {
          const latestOutline = latestByType.outline_gen;
          if (latestOutline && !isTaskConsumed(latestOutline.task_id)) {
            if (!latestOutline.success && latestOutline.status !== 'cancelled') {
              setError(latestOutline.error || '大纲生成失败，请重试');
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
            if (!requestedTab) {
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
          if (!requestedTab && !activeBatch && activeChapters.length === 0) {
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
                text: latestStructure.progress_message || '后台标准目录骨架已生成并保存至大纲',
              });
            }
            markTaskConsumed(latestStructure.task_id);
          }
        }

        // 6) AI 章节精修（扩写/润色/精简/量化）任务恢复 / 刚完成对比预览回显
        if (activeExpand) {
          const expandCid = String(activeExpand.meta?.chapter_id || '').trim();
          if (expandCid) {
            const focusCid = selectedChapterIdRef.current || snapChapterId || '';
            if (focusCid === expandCid) {
              setActiveToolDrawer('expand');
            }
            void pollExpandTask(projectId, expandCid, activeExpand.task_id, reqSeq, activeExpand, null);
          }
        } else {
          const latestExpand = latestByType.chapter_expand;
          if (latestExpand && !isTaskConsumed(latestExpand.task_id)) {
            if (!latestExpand.success && latestExpand.status !== 'cancelled') {
              setError(latestExpand.error || '后台 AI 章节精修失败，请重试');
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
                  expData?.mode || latestExpand.meta?.mode || latestExpand.meta?.action || 'expand',
                ) as 'expand' | 'polish' | 'condense' | 'quantify';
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
                    setActiveToolDrawer('expand');
                  }
                }
              } catch {
                // 忽略拉取精修结果失败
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

        if (shouldSyncWorkflow) {
          void refreshProjects().catch(() => undefined);
        }
      } catch {
        // 静默忽略任务探测失败，不影响主页面加载
      }
    },
    [
      requestedTab,
      pollOutlineTask,
      pollPipelineTask,
      pollBatchTask,
      pollStructureTask,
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
    setAiImageHistoryByChapter({});
    setAiImagePromptsByChapter({});
    completedExpandByChapterRef.current = {};
    selectedChapterIdRef.current = '';
    chapterNodeIdMapRef.current = {};
    savedOutlineNodeIdByTitleRef.current = {};
    setPipelineRunning(false);
    setPipelineResumeStage(null);
    setLoading(false);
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
    setChapters([]);
    setChaptersLoading(Boolean(selectedProjectId));
    setChaptersError('');
    setSelectedChapterId('');
    setChapterLoading(false);
    setStreamContent('');
    setChapterSupplement('');
    setChapterHints(null);
    setChapterHasIllustration(false);
    setChapterIllustrationUrl('');
    setActiveToolDrawer('none');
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
    setGates([]);
    setPipelineGates([]);
    setPipelineGateNotes({});
    setPipelineProgress(null);
    setPipelineMsg(null);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    setChapterLint(null);

    const snap = selectedProjectId
      ? useTaskStore.getState().getPageSnapshot<{
          activeSection?: 'outline' | 'generate' | 'gate';
          selectedChapterId?: string;
          expandPreview?: ChapterExpandData | null;
          expandSelectionRange?: { start: number; end: number } | null;
          expandMode?: 'expand' | 'polish' | 'condense' | 'quantify';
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

    preferredChapterIdRef.current = snap?.selectedChapterId || '';
    restoredExpandRef.current =
      snap?.expandPreview && snap?.selectedChapterId
        ? {
            chapterId: snap.selectedChapterId,
            preview: snap.expandPreview,
            selectionRange: snap.expandSelectionRange || null,
            mode: snap.expandMode,
          }
        : null;

    if (!requestedTab && requestedDrawer !== 'supplement' && snap?.activeSection) {
      setActiveSection(snap.activeSection);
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
    if (snap?.activeToolDrawer && requestedDrawer !== 'supplement') {
      setActiveToolDrawer(snap.activeToolDrawer);
    }
    setShowPipelinePanel(Boolean(snap?.showPipelinePanel));
    snapshotHydratedProjectRef.current = selectedProjectId;

    if (selectedProjectId) {
      void loadGates(selectedProjectId);
      void loadPipelineGates(selectedProjectId);
      void loadChapters(selectedProjectId);
      void loadOutline(selectedProjectId);
      void recoverProjectTasks(selectedProjectId, reqSeq, snap?.selectedChapterId);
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

  // 响应 URL ?tab=generate / ?tab=outline / ?tab=gate 及 ?drawer=supplement 参数（如从归类助手直达章节补充素材抽屉）
  useEffect(() => {
    if (!requestedTab && !requestedDrawer) return;
    const wantsSupplementDrawer = requestedDrawer === 'supplement';
    if (!wantsSupplementDrawer && (requestedTab === 'outline' || requestedTab === 'gate')) {
      setActiveSection(requestedTab);
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('tab');
      setSearchParams(nextParams, { replace: true });
      return;
    }
    if (requestedTab === 'generate' || wantsSupplementDrawer) {
      if (!selectedProjectId || chaptersLoading) return;
      if (chapters.length > 0) {
        setActiveSection('generate');
        if (wantsSupplementDrawer) {
          setActiveToolDrawer('supplement');
        }
      } else {
        setActiveSection('outline');
      }
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('tab');
      nextParams.delete('drawer');
      setSearchParams(nextParams, { replace: true });
    }
  }, [
    requestedTab,
    requestedDrawer,
    selectedProjectId,
    chapters.length,
    chaptersLoading,
    searchParams,
    setSearchParams,
  ]);

  // 点击菜单外部或按 Esc 关闭企业占位符快捷插入菜单
  useEffect(() => {
    if (!showPlaceholderMenu || !manualEditMode) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (placeholderMenuRef.current && !placeholderMenuRef.current.contains(e.target as Node)) {
        setShowPlaceholderMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowPlaceholderMenu(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showPlaceholderMenu]);

  // 视口切换回桌面端或按 Esc 时自动收起手机端章节目录抽屉
  useEffect(() => {
    if (!isMobile && mobileChapterDrawerOpen) {
      setMobileChapterDrawerOpen(false);
    }
  }, [isMobile, mobileChapterDrawerOpen]);

  useEffect(() => {
    if (!mobileChapterDrawerOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileChapterDrawerOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [mobileChapterDrawerOpen]);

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
      chapterLoadSeqRef.current += 1;
      expandSeqRef.current += 1;
      setExpandLoading(false);
      setExpandApplying(false);
      setChapterSaving(false);
      setSupplementSaving(false);
      setRevisionBusy(false);
      setStreamContent('');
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
      setChapterLoading(false);
      return;
    }
    if (selectedChapterIdRef.current !== selectedChapterId) {
      return;
    }

    // 若新选中的章节正在后台单章流式生成中：
    if (selectedChapterId in activeChapterTasksRef.current) {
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
    const reqProjSeq = projectSeqRef.current;
    const reqSeq = ++chapterLoadSeqRef.current;
    expandSeqRef.current += 1;
    // 立即清空上一章内容，防止串章显示
    setStreamContent('');
    setChapterSupplement('');
    setChapterHints(null);
    setChapterHasIllustration(false);
    setChapterIllustrationUrl('');
    setRevisionHistory([]);
    setChapterVersions([]);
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
    setChapterLint(null);
    setActiveToolDrawer((prev) =>
      prev === 'expand' && completedExpandByChapterRef.current[reqChapterId] ? 'expand' : 'none',
    );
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
        setChapterSupplement(ch?.supplement || '');
        setChapterHints(ch?.chapter_hints || null);
        setChapterHasIllustration(Boolean(ch?.has_illustration || illUrl));
        setChapterIllustrationUrl(illUrl);
        setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
        setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
        setContentDirty(false);
        setSupplementDirty(false);
        // 若从快照或后台异步精修缓存恢复了当前章节的扩写预览，同步还原
        const cachedBgExpand = completedExpandByChapterRef.current[reqChapterId];
        if (cachedBgExpand) {
          setExpandPreview(cachedBgExpand.preview);
          setExpandSelectionRange(cachedBgExpand.selectionRange);
          if (cachedBgExpand.mode) {
            setExpandMode(cachedBgExpand.mode);
          }
          setActiveToolDrawer('expand');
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
              ? `当前项目已有一版大纲，其中 ${genCount} 个章节已生成正文/草稿。\n系统将基于当前目录按您的修改意见重写大纲：\n「${feedbackPreview}」\n\n重写将覆盖现有大纲；一级标题发生变化的章节，其已生成的正文会被清除。\n\n确定要按意见重写大纲吗？`
              : `系统将基于当前目录按您的修改意见重写大纲：\n「${feedbackPreview}」\n\n重写后将覆盖现有目录结构，确定要继续吗？`
            : genCount > 0
              ? `当前项目已有一版大纲，其中 ${genCount} 个章节已生成正文/草稿。\n重新生成将覆盖现有大纲；标题发生变化的章节，其已生成的正文会被清除。\n\n确定要重新生成吗？`
              : '当前项目已有一版大纲，重新生成将覆盖它（不保留旧版）。\n\n确定要继续吗？',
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
    const isRewrite = Boolean(feedbackText);
    const mode = outlineModeRef.current;

    setShowRegenBar(false);
    setLoading(true);
    setOutlineRewriteRunning(isRewrite);
    setError('');
    setOutlineSaveMsg(null);
    setOutlineBasis(null);
    setGeneratingProgress(isRewrite ? '提交按意见重写任务...' : '提交生成任务...');

    try {
      const payload = isRewrite
        ? {
            feedback: feedbackText,
            ...(outlineNodes.length > 0
              ? { current_outline: serializeOutlineForRewrite(outlineNodes) }
              : {}),
          }
        : undefined;
      const submitRes = await api.post(
        `/generate/${projectId}/outline?mode=${encodeURIComponent(mode)}`,
        payload,
      );
      if (isStale()) return;
      const taskId = submitRes.data?.task_id;
      const effectiveRewrite = Boolean(submitRes.data?.rewritten ?? isRewrite);
      if (!taskId) {
        const chapterCount = extractOutlineChapterCount(submitRes.data);
        processOutlineResult(projectId, submitRes.data, true, reqSeq);
        void refreshChapterNodeIdMap(projectId, reqSeq);
        void loadGates(projectId);
        void loadPipelineGates(projectId);
        setOutlineRewriteRunning(false);
        if (effectiveRewrite) {
          setOutlineFeedback('');
        }
        setOutlineSaveMsg({
          type: 'success',
          text: effectiveRewrite
            ? `已按修改意见重写大纲并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}，评分覆盖率已自动刷新`
            : `已重新生成标书大纲并自动同步${chapterCount > 0 ? `（共 ${chapterCount} 章）` : ''}`,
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
            ? '正在按修改意见重写标书大纲，请耐心等待（约 1-3 分钟）...'
            : '大纲生成中，请耐心等待（约 1-3 分钟）...',
          meta: { rewritten: effectiveRewrite },
        },
        effectiveRewrite,
      );
    } catch (e: unknown) {
      if (isStale()) return;
      setGeneratingProgress('');
      setError(getApiErrorMessage(e, isRewrite ? '按意见重写大纲失败' : '大纲生成失败'));
      setLoading(false);
      setOutlineRewriteRunning(false);
    }
  };

  /**
   * 模拟后端 sync_chapters_from_outline 的两阶段匹配规则（先按标题队列匹配，再按 node_id 匹配），
   * 返回在保存 targetNodes 后因既不匹配新 node.id 也不匹配新 title 而将被永久删除的已生成正文/草稿章节。
   */
  const findChaptersLostByOutline = useCallback(
    (targetNodes: OutlineNode[], matchByNodeId: boolean = true): ChapterInfo[] => {
      const withContent = chapters.filter(
        (c) => (isChapterCompleted(c.status) || c.status === 'partial') && (c.word_count || 0) > 0,
      );
      if (withContent.length === 0) return [];

      const nodeTitlePool = new Map<string, OutlineNode[]>();
      for (const node of targetNodes) {
        const t = (node.title || '').trim();
        const list = nodeTitlePool.get(t) || [];
        list.push(node);
        nodeTitlePool.set(t, list);
      }

      const matchedChapterIds = new Set<string>();
      const matchedNodes = new Set<OutlineNode>();
      for (const ch of chapters) {
        const t = (ch.title || '').trim();
        const pool = nodeTitlePool.get(t);
        if (pool && pool.length > 0) {
          const matchedNode = pool.shift()!;
          matchedNodes.add(matchedNode);
          matchedChapterIds.add(ch.id);
        }
      }

      if (matchByNodeId) {
        const remainingNodeIds = new Set<string>();
        for (const node of targetNodes) {
          if (!matchedNodes.has(node)) {
            const nid = (node.id || '').trim();
            if (nid) remainingNodeIds.add(nid);
          }
        }
        if (remainingNodeIds.size > 0) {
          const savedMap = chapterNodeIdMapRef.current;
          const titleFallbackMap = savedOutlineNodeIdByTitleRef.current;
          for (const ch of chapters) {
            if (matchedChapterIds.has(ch.id)) continue;
            const mappedNodeId =
              savedMap[ch.id] ||
              titleFallbackMap[(ch.title || '').trim()] ||
              ch.id;
            if (mappedNodeId && remainingNodeIds.has(mappedNodeId)) {
              matchedChapterIds.add(ch.id);
              remainingNodeIds.delete(mappedNodeId);
            }
          }
        }
      }

      return withContent.filter((ch) => !matchedChapterIds.has(ch.id));
    },
    [chapters],
  );

  // 将标准目录库接口返回的 flatSections 转换为树形 OutlineNode[]
  const parseStructureSectionsToNodes = (
    flatSections: Array<Record<string, unknown>>,
    structureType: string,
  ): OutlineNode[] => {
    const roots: OutlineNode[] = [];
    let lastLevel1: OutlineNode | null = null;
    const ts = Date.now();
    flatSections.forEach((s, idx) => {
      const node: OutlineNode = {
        id: `tpl_${structureType}_${ts}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
        title: String(s.title ?? '').trim() || `标准章节 ${idx + 1}`,
        level: Number(s.level ?? 1),
        children: [],
        status: 'pending',
        page_target: typeof s.page_target === 'number' ? s.page_target : undefined,
      };
      if (node.level <= 1 || !lastLevel1) {
        node.level = 1;
        roots.push(node);
        lastLevel1 = node;
      } else {
        lastLevel1.children.push(node);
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
      setOutlineNodes(nextNodes);
      setOutlineDirty(true);
      setOutlineResult(null);
      setOutlineBasis(null);
      setOutlineCoverageStale(true);
      await generateApi.saveOutline(projectId, nextNodes);
      if (isStale()) return;
      setOutlineDirty(false);
      setHasSavedOutline(true);
      syncSavedOutlineNodeMap(nextNodes);
      await loadChapters(projectId);
      if (isStale()) return;
      void refreshChapterNodeIdMap(projectId, reqSeq);
      void loadGates(projectId);
      void loadPipelineGates(projectId);
      await evaluateCoverage(projectId, nextNodes, false, true);
      if (isStale()) return;

      setOutlineSaveMsg({
        type: 'success',
        text: `已使用「${tplLabel}」目录骨架替换大纲并自动保存（共 ${nextNodes.length} 章）`,
      });
      setTimeout(() => {
        if (projectSeqRef.current === reqSeq) setOutlineSaveMsg(null);
      }, 4500);
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineDirty(true);
      setError(getApiErrorMessage(e, '替换大纲并保存失败'));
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
            text: `「${tplLabel}」目录中的章节均已在大纲中，无需重复追加`,
          });
          setStructureLoadingKey(null);
          return;
        }
        nextNodes = [...outlineNodes, ...nonDupRoots];
      } else {
        nextNodes = templateRoots;
      }
      setOutlineNodes(nextNodes);
      setOutlineDirty(true);
      clearOutlineResultCoverage();
      setOutlineCoverageStale(true);
      await generateApi.saveOutline(projectId, nextNodes);
      if (isStale()) return;
      setOutlineDirty(false);
      setHasSavedOutline(true);
      syncSavedOutlineNodeMap(nextNodes);
      await loadChapters(projectId);
      if (isStale()) return;
      void refreshChapterNodeIdMap(projectId, reqSeq);
      void loadGates(projectId);
      void loadPipelineGates(projectId);
      await evaluateCoverage(projectId, nextNodes, false, true);
      if (isStale()) return;
      setOutlineSaveMsg({
        type: 'success',
        text: `已从「${tplLabel}」目录库追加 ${addedCount} 个章节并自动保存，评分覆盖率已刷新`,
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
          ? `确定要使用「${tplLabel}」标准分册目录替换当前大纲吗？\n\n当前项目已有 ${outlineNodes.length} 个一级章节（含 ${generatedCount} 个已生成正文/草稿的章节），替换后不匹配的旧章节将被清除。如需保留现有章节，请改用「+ 追加到大纲」。`
          : `确定要使用「${tplLabel}」标准分册目录完全覆盖现有大纲（当前有 ${outlineNodes.length} 个一级章节）吗？\n如需保留现有章节，请改用「+ 追加到大纲」。`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    await startStructureTask(structureType, mode);
  };

  // 从评分覆盖表补齐单个缺失章节 -> 立即保存大纲 + 同步章节 + 实时重算覆盖率
  const handleAddCoverageSection = async (title: string, scoreItem: string) => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const existing = collectOutlineTitles(outlineNodes);
    if (existing.has(cleanTitle.toLowerCase())) {
      setCoverageFeedbackMsg(`大纲中已存在「${cleanTitle}」，无需重复添加。`);
      return;
    }

    const prevRate = parseCoverageRate(scoreCoverage);
    const newNode: OutlineNode = {
      id: `cov_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: cleanTitle,
      level: 1,
      children: [],
      score_mapping: scoreItem ? [scoreItem] : undefined,
      status: 'pending',
    };
    const updatedNodes = [...outlineNodes, newNode];
    setOutlineNodes(updatedNodes);
    setOutlineDirty(true);
    setCoverageSyncing(true);
    setCoverageFeedbackMsg('');
    setError('');
    try {
      const nextPayload = await evaluateCoverage(projectId, updatedNodes, true, false, true);
      if (isStale()) return;
      if (!nextPayload) {
        setOutlineDirty(true);
        setError('补齐章节并保存大纲未完成，请点击「保存大纲修改」重试');
        return;
      }
      clearOutlineResultCoverage();
      setOutlineDirty(false);
      setHasSavedOutline(true);
      syncSavedOutlineNodeMap(updatedNodes);
      await loadChapters(projectId);
      if (isStale()) return;
      void refreshChapterNodeIdMap(projectId, reqSeq);
      void loadGates(projectId);
      void loadPipelineGates(projectId);
      const nextRate = parseCoverageRate(nextPayload);
      const rateDelta =
        prevRate !== null && nextRate !== null && prevRate !== nextRate
          ? `，覆盖率已提升：${prevRate}% → ${nextRate}%`
          : nextRate !== null
          ? `，当前覆盖率 ${nextRate}%`
          : '';
      setCoverageFeedbackMsg(`已补齐章节「${cleanTitle}」并自动保存同步大纲${rateDelta}`);
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineDirty(true);
      setCoverageFeedbackMsg('');
      setError(getApiErrorMessage(e, '补齐章节并更新覆盖率失败，变更尚未保存，请点击「保存大纲修改」重试'));
    } finally {
      if (!isStale()) {
        setCoverageSyncing(false);
      }
    }
  };

  // 一键补齐全部缺失章节 -> 立即保存大纲 + 同步章节 + 实时重算覆盖率
  const handleAddAllUncoveredSections = async (items: Array<{ title: string; scoreItem: string }>) => {
    if (!selectedProjectId || items.length === 0) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    const existing = collectOutlineTitles(outlineNodes);
    const toAdd: OutlineNode[] = [];
    const baseTs = Date.now();
    items.forEach((item, idx) => {
      const cleanTitle = item.title.trim();
      const key = cleanTitle.toLowerCase();
      if (!cleanTitle || existing.has(key)) return;
      existing.add(key);
      toAdd.push({
        id: `cov_${baseTs}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
        title: cleanTitle,
        level: 1,
        children: [],
        score_mapping: item.scoreItem ? [item.scoreItem] : undefined,
        status: 'pending',
      });
    });

    if (toAdd.length === 0) {
      setCoverageFeedbackMsg('所有缺失评分项均已在大纲中。');
      return;
    }

    const prevRate = parseCoverageRate(scoreCoverage);
    const updatedNodes = [...outlineNodes, ...toAdd];
    setOutlineNodes(updatedNodes);
    setOutlineDirty(true);
    setCoverageSyncing(true);
    setCoverageFeedbackMsg('');
    setError('');
    try {
      const nextPayload = await evaluateCoverage(projectId, updatedNodes, true, false, true);
      if (isStale()) return;
      if (!nextPayload) {
        setOutlineDirty(true);
        setError('批量补齐章节并保存大纲未完成，请点击「保存大纲修改」重试');
        return;
      }
      clearOutlineResultCoverage();
      setOutlineDirty(false);
      setHasSavedOutline(true);
      syncSavedOutlineNodeMap(updatedNodes);
      await loadChapters(projectId);
      if (isStale()) return;
      void refreshChapterNodeIdMap(projectId, reqSeq);
      void loadGates(projectId);
      void loadPipelineGates(projectId);
      const nextRate = parseCoverageRate(nextPayload);
      const rateDelta =
        prevRate !== null && nextRate !== null && prevRate !== nextRate
          ? `，覆盖率实时提升：${prevRate}% → ${nextRate}%`
          : nextRate !== null
          ? `，当前覆盖率 ${nextRate}%`
          : '';
      setCoverageFeedbackMsg(`已一键补齐 ${toAdd.length} 个缺失章节并自动保存大纲${rateDelta}`);
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineDirty(true);
      setCoverageFeedbackMsg('');
      setError(getApiErrorMessage(e, '批量补齐缺失章节失败，变更尚未保存，请点击「保存大纲修改」重试'));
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
      await generateApi.saveOutline(projectId, nodesToSave);
      if (isStale()) return;
      clearOutlineResultCoverage();
      setOutlineCoverageStale(true);
      setOutlineDirty(false);
      setHasSavedOutline(true);
      syncSavedOutlineNodeMap(nodesToSave);
      setOutlineSaveMsg({ type: 'success', text: '大纲已保存，章节列表与评分覆盖诊断已同步' });
      await loadChapters(projectId);
      if (isStale()) return;
      void refreshChapterNodeIdMap(projectId, reqSeq);
      void loadGates(projectId);
      void loadPipelineGates(projectId);
      await evaluateCoverage(projectId, nodesToSave, false, true);
    } catch (e: unknown) {
      if (isStale()) return;
      setOutlineSaveMsg({ type: 'error', text: getApiErrorMessage(e, '大纲保存失败') });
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
        `保存当前大纲将永久删除以下 ${lostChapters.length} 个已生成正文/草稿的章节（含补充说明、历史版本与配图）：\n${formatLostChaptersList(lostChapters)}\n\n删除后无法恢复，确定要继续保存吗？`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    await doSaveOutline(effectiveNodes);
  };

  const handleAddRootOutlineNode = () => {
    const newId = `new_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
    const newNode: OutlineNode = {
      id: newId,
      title: '新章节',
      level: 1,
      children: [],
      status: 'pending',
    };
    setOutlineNodes((prev) => [...prev, newNode]);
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
        setChapterSaveMsg({ type: 'success', text: '本章补充说明已保存，AI 生成或重写时将自动融合' });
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
          text: '已清空本章多轮修改建议记忆',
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
  const handleRestoreVersion = async (versionId: string) => {
    if (!selectedProjectId || !selectedChapterId || isCurrentChapterStreaming || restoringVersionId) return;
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
        setPreviewVersionId(null);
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

  const handleStreamGenerate = async (
    chapterId: string,
    opts?: { revisionInstruction?: string; useExistingContent?: boolean },
  ) => {
    if (!selectedProjectId || !chapterId || batchRunning) return;
    if (chapterId in activeChapterTasksRef.current || activeSseChapterIdRef.current === chapterId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const reqChapterSeq = chapterLoadSeqRef.current;
    const trimmedRevision = opts?.revisionInstruction?.trim() || '';
    const unsavedDraft =
      contentDirty && streamContent.trim() ? streamContent : undefined;
    const ok = await runStreamOnce(chapterId, {
      mode: genMode,
      supplement: chapterSupplement,
      revisionInstruction: trimmedRevision || undefined,
      useExistingContent: opts?.useExistingContent,
      applyRevisionHistory,
      currentContent: unsavedDraft,
    });
    if (
      ok &&
      reqSeq === projectSeqRef.current &&
      reqChapterSeq === chapterLoadSeqRef.current &&
      selectedProjectIdRef.current === projectId &&
      selectedChapterIdRef.current === chapterId
    ) {
      if (trimmedRevision) {
        setRevisionInstruction('');
      }
      if (!lastStreamWarningRef.current) {
        setChapterSaveMsg({
          type: 'success',
          text: trimmedRevision
            ? '已按修改建议重新生成本章正文并自动保存，本轮建议已记入多轮上下文记忆'
            : '本章正文已生成完成并自动保存',
        });
        setTimeout(() => {
          if (projectSeqRef.current === reqSeq && chapterLoadSeqRef.current === reqChapterSeq) {
            setChapterSaveMsg(null);
          }
        }, 4000);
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
    if (!projectId) return;
    const reqSeq = projectSeqRef.current;
    batchPollTokenRef.current += 1;

    let tid = batchTaskIdRef.current || batchTaskId;
    if (!tid) {
      try {
        const res = await tasksApi.list({
          project_id: projectId,
          task_types: ['batch_chapter_gen'],
        });
        tid = (res.data?.active_tasks || [])[0]?.task_id || null;
      } catch {
        // 忽略探测异常
      }
    }

    if (tid) {
      try {
        await tasksApi.cancel(tid);
      } catch {
        // 忽略已终态取消异常
      }
      useTaskStore.getState().markTaskConsumed(tid);
    }

    if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
    batchTaskIdRef.current = null;
    setBatchTaskId(null);
    setBatchRunning(false);
    setBatchCurrentChapterId(null);
    setBatchActiveChapters([]);
    setBatchProgress(null);
    setError('批量生成已停止，已完成章节已自动保留。再次点击「一键生成未完成章节」将继续生成剩余章节。');
    await loadChapters(projectId);
    if (selectedChapterIdRef.current) {
      void refreshSelectedChapterContent(projectId, selectedChapterIdRef.current, reqSeq);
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
    setRevisionInstruction((prev) => {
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
    if (!streamContent) return;
    try {
      await navigator.clipboard.writeText(streamContent);
      setContentCopied(true);
      setTimeout(() => setContentCopied(false), 2000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = streamContent;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setContentCopied(true);
      setTimeout(() => setContentCopied(false), 2000);
    }
  };

  const requestSectionChange = (target: 'outline' | 'generate' | 'gate') => {
    if (target === activeSection) return;
    if (target === 'generate' && !chaptersLoading && chapters.length === 0) return;
    if (activeSection === 'outline' && target === 'generate' && (outlineDirty || Boolean(editingNode))) {
      setPendingConfirmAction({ type: 'switch_section', targetSection: target });
      setOverwriteMsg(
        '当前大纲存在尚未保存的修改，直接进入「② 章节正文生成与精修」不会同步这些修改（仍将使用上次保存的章节列表）。\n\n确定要直接切换吗？',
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
    if (!chapterId || chapterId === selectedChapterId) return;
    if (!isCurrentChapterStreaming && (contentDirty || supplementDirty)) {
      const dirtyParts: string[] = [];
      if (contentDirty) dirtyParts.push('章节正文');
      if (supplementDirty) dirtyParts.push('章节补充说明');
      setPendingConfirmAction({ type: 'switch_chapter', chapterId });
      setOverwriteMsg(
        `当前章节的${dirtyParts.join('与')}存在未保存修改，切换章节后这些修改将被丢弃。\n\n确定要放弃未保存修改并切换章节吗？`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    setSelectedChapterId(chapterId);
  };

  const getGateReadinessError = useCallback(
    (stage: string): string | null => {
      if (stage === 'interpret_review') {
        const hasInterpret = currentProjectWorkflow
          ? Boolean(currentProjectWorkflow.interpret_completed)
          : outlineNodes.length > 0 || chapters.length > 0;
        if (!hasInterpret) {
          return '当前项目尚未完成有效的招标解读，请先在「Step 1 招标解读」完成解读后再确认此闸门';
        }
      } else if (stage === 'outline_review') {
        if (outlineNodes.length === 0) {
          return '当前项目暂无大纲节点，请先在「① 大纲编排与评分覆盖」生成或保存标书大纲后再确认此闸门';
        }
      } else if (stage === 'content_review') {
        if (completedChaptersCount === 0) {
          return '当前项目尚无已生成正文的章节，请先在「② 章节正文生成与精修」生成正文后再确认此闸门';
        }
      } else if (stage === 'check_review' || stage === 'format_review' || stage === 'final_review') {
        if (completedChaptersCount === 0) {
          return '当前项目尚无已生成正文的章节，请先完成章节正文生成后再确认此闸门';
        }
      }
      return null;
    },
    [currentProjectWorkflow, outlineNodes.length, chapters.length, completedChaptersCount],
  );

  const handleConfirmGate = async (stage: string) => {
    if (!selectedProjectId) return;
    const readinessError = getGateReadinessError(stage);
    if (readinessError) {
      setError(readinessError);
      return;
    }
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    setError('');
    try {
      await projectApi.confirmGate(projectId, stage);
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      await Promise.all([loadGates(projectId), loadPipelineGates(projectId)]);
    } catch (e: unknown) {
      if (reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId) return;
      setError(getApiErrorMessage(e, '闸门确认失败'));
    }
  };

  const countOutlineNodes = (nodes: OutlineNode[]): number =>
    nodes.reduce((acc, n) => acc + 1 + countOutlineNodes(n.children || []), 0);

  const getGatePreview = (
    stage: string,
  ): { text: string; jumpTo?: 'outline' | 'generate'; jumpLabel?: string } | null => {
    if (stage === 'interpret_review') {
      return { text: '审核对象：招标文件解读结果（关键信息、评分办法、实质性要求），请在「招标解读」页核对' };
    }
    if (stage === 'outline_review') {
      if (outlineNodes.length === 0) {
        return { text: '尚未生成大纲 —— 请先在「① 大纲编排与评分覆盖」页生成或导入大纲' };
      }
      const total = countOutlineNodes(outlineNodes);
      const titles = outlineNodes
        .slice(0, 4)
        .map((n) => n.title)
        .filter(Boolean)
        .join(' / ');
      return {
        text: `当前大纲：${outlineNodes.length} 个一级章节、共 ${total} 个节点（${titles}${outlineNodes.length > 4 ? ' …' : ''}）`,
        jumpTo: 'outline',
        jumpLabel: '去查看大纲',
      };
    }
    if (stage === 'content_review') {
      if (chapters.length === 0) {
        return { text: '尚无章节 —— 大纲落库后即可逐章生成正文' };
      }
      return {
        text: `正文进度：${completedChaptersCount}/${chapters.length} 章已生成，合计约 ${totalGeneratedWords} 字`,
        jumpTo: 'generate',
        jumpLabel: '去查看正文',
      };
    }
    if (stage === 'check_review') {
      return {
        text:
          liveCoverageRate !== null
            ? `审核对象：评分覆盖率 ${liveCoverageRate}%（可在「① 大纲编排与评分覆盖」与独立工具「标书合规审查」中核验）`
            : '审核对象：合规性与质量检查报告，建议完成覆盖诊断与合规审查',
      };
    }
    if (stage === 'format_review') {
      return { text: '审核对象：排版后的 Word 文档（目录、页码、样式是否符合招标要求）' };
    }
    if (stage === 'final_review') {
      return { text: '审核对象：最终完整标书，确认无误后在「Step 3 标书导出」下载提交' };
    }
    return null;
  };

  const handleGenerateAiImage = async (promptOverride?: string) => {
    const reqChapterId = selectedChapterId;
    const chapterKey = reqChapterId || '__project__';
    const overrideText = (promptOverride || '').trim();
    if (overrideText) {
      setAiImagePromptsByChapter((prev) => ({ ...prev, [chapterKey]: overrideText }));
    }
    const rawPrompt = overrideText || (aiImagePromptsByChapterRef.current[chapterKey] || '').trim();
    const promptText =
      rawPrompt ||
      (selectedChapter?.title
        ? `Professional technical diagram for bidding section: ${selectedChapter.title}`
        : '');
    if (!promptText) return;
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
      const res = await aiImageApi.generate(
        {
          prompt: promptText,
          provider: aiImageProvider || 'default',
          provider_id: aiImageProvider || '',
          image_size: aiImageSize,
          remove_watermark: removeWatermark,
          ...(projectId ? { project_id: projectId } : {}),
          ...(reqChapterId ? { chapter_id: reqChapterId } : {}),
        },
        { asyncMode: true },
      );
      if (isProjectStale()) return;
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
            progress_message: '正在生成本章配图...',
            meta: { chapter_id: reqChapterId || '', prompt: promptText.slice(0, 80) },
          },
          promptText,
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
      if (!boundOk && imageUrl && projectId && reqChapterId) {
        try {
          await generateApi.saveChapterIllustration(projectId, reqChapterId, {
            image_url: inner.image_url || inner.url,
            base64: inner.base64,
          });
          boundOk = true;
        } catch {
          /* 落盘失败不阻断前端预览 */
        }
        if (isProjectStale()) return;
      }
      if (imageUrl) {
        setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: imageUrl }));
        setAiImageHistoryByChapter((prev) => ({
          ...prev,
          [chapterKey]: [
            { prompt: promptText, url: imageUrl, timestamp: Date.now() },
            ...(prev[chapterKey] || []),
          ].slice(0, 5),
        }));
      }
      if (boundOk) {
        if (projectId) {
          void loadChapters(projectId);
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

  const handleSelectHistoryImage = async (url: string) => {
    if (!url) return;
    const reqChapterId = selectedChapterId;
    const chapterKey = reqChapterId || '__project__';
    setAiImageResultByChapter((prev) => ({ ...prev, [chapterKey]: url }));
    setChapterIllustrationUrl(url);
    setChapterHasIllustration(true);
    if (selectedProjectId && reqChapterId) {
      try {
        await generateApi.saveChapterIllustration(
          selectedProjectId,
          reqChapterId,
          url.startsWith('data:') ? { base64: url } : { image_url: url },
        );
        void loadChapters(selectedProjectId);
      } catch {
        /* 历史切换保存失败不阻断预览 */
      }
    }
  };

  const handleInsertIllustrationPlaceholder = () => {
    const marker = `\n[插图位置：${selectedChapter?.title || '核心架构'}示意图]\n`;
    const textarea = manualEditorRef.current;
    if (textarea) {
      const start = textarea.selectionStart ?? streamContent.length;
      const end = textarea.selectionEnd ?? streamContent.length;
      const next = streamContent.slice(0, start) + marker + streamContent.slice(end);
      setStreamContent(next);
      setContentDirty(true);
      setTimeout(() => {
        textarea.focus();
        const cursorPos = start + marker.length;
        textarea.setSelectionRange(cursorPos, cursorPos);
      }, 0);
    } else {
      setStreamContent((prev) => `${prev}${marker}`);
      setContentDirty(true);
    }
  };

  const handleInsertPlaceholderSnippet = (snippet: string, blockLine?: boolean) => {
    const textarea = manualEditorRef.current;
    const { nextContent, cursorPos } = insertSnippetAtCursor(
      streamContent,
      snippet,
      textarea?.selectionStart,
      textarea?.selectionEnd,
      { blockLine },
    );
    setStreamContent(nextContent);
    setContentDirty(true);
    setShowPlaceholderMenu(false);
    if (textarea) {
      setTimeout(() => {
        textarea.focus();
        textarea.setSelectionRange(cursorPos, cursorPos);
      }, 0);
    }
  };

  const handleOutlineDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const next = reorderOutlineSiblings(outlineNodes, String(active.id), String(over.id));
    if (next) {
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(true);
    }
  };

  const handleMoveOutlineNode = (nodeId: string, offset: -1 | 1) => {
    const next = moveOutlineNodeByOffset(outlineNodes, nodeId, offset);
    if (next) {
      setOutlineNodes(next);
      setOutlineDirty(true);
      setOutlineCoverageStale(true);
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

  const renderOutlineNode = (
    node: OutlineNode,
    depth: number = 0,
    siblingIndex: number = 0,
    siblingCount: number = 1,
  ) => {
    const isEditing = editingNode === node.id;
    const hasChildren = Boolean(node.children && node.children.length > 0);
    const isCollapsed = Boolean(collapsedOutlineIds[node.id]);

    // 合并节点自带 score_mapping（兼容 string 与 C4 {sp_id, score} 对象）与实时覆盖诊断返回的对应评分项名称
    const coverageMatched = sectionScoreMap.get(node.title.trim().toLowerCase()) || [];
    const nodeScoreLabels = (node.score_mapping || [])
      .map((item) =>
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? `${item.sp_id}${item.score !== undefined ? `(${item.score}分)` : ''}`
            : '',
      )
      .filter(Boolean);
    const mergedScores = Array.from(new Set([...nodeScoreLabels, ...coverageMatched]));

    return (
      <SortableOutlineItemWrapper key={node.id} id={node.id} disabled={isEditing}>
        {({ attributes, listeners, isDragging }) => (
          <div>
            <div
              className={`bm-outline-row${isEditing ? ' is-editing' : ''}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: isMobile ? 'wrap' : undefined,
                gap: isMobile ? '6px' : '8px',
                minHeight: '36px',
                padding: isMobile ? '6px 8px' : '5px 10px',
                borderRadius: '7px',
                fontSize: depth === 0 ? '13.5px' : '13px',
                background: isDragging ? 'var(--color-primary-light)' : undefined,
                borderColor: isDragging ? 'var(--color-primary-border)' : undefined,
              }}
            >
              <button
                type="button"
                {...attributes}
                {...listeners}
                disabled={isEditing}
                title="按住上下拖动调整顺序"
                aria-label={`拖动排序 ${node.title}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '2px',
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--color-text-muted)',
                  cursor: isEditing ? 'default' : isDragging ? 'grabbing' : 'grab',
                  flexShrink: 0,
                  touchAction: 'none',
                }}
              >
                <GripVertical size={14} style={{ opacity: 0.8 }} />
              </button>

              {hasChildren ? (
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedOutlineIds((prev) => ({ ...prev, [node.id]: !prev[node.id] }))
                  }
                  title={isCollapsed ? '展开子章节' : '收起子章节'}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '2px',
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--color-text-secondary)',
                    cursor: 'pointer',
                    flexShrink: 0,
                  }}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                </button>
              ) : (
                <span style={{ width: '18px', flexShrink: 0 }} />
              )}

              {isEditing ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1 }}>
                  <input
                    value={editText}
                    onChange={(e) => setEditText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSaveEdit(node.id);
                      if (e.key === 'Escape') handleCancelEdit();
                    }}
                    className="bm-input bm-input-sm"
                    style={{ flex: 1, height: '28px' }}
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={() => handleSaveEdit(node.id)}
                    className="bm-btn bm-btn-primary bm-btn-sm bm-btn-icon"
                    style={{ width: '28px', height: '28px' }}
                    title="确认修改"
                  >
                    <Check size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={handleCancelEdit}
                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                    style={{ width: '28px', height: '28px' }}
                    title="取消"
                  >
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <>
                  <span
                    onClick={() => {
                      flushInlineOutlineEdit();
                      setEditingNode(node.id);
                      setEditText(node.title);
                    }}
                    title="点击修改章节名称"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontWeight: depth === 0 ? 600 : depth === 1 ? 500 : 400,
                      color: depth === 0 ? 'var(--color-text)' : 'var(--color-text-body)',
                      lineHeight: 1.45,
                      cursor: 'text',
                    }}
                  >
                    {node.title}
                    {hasChildren && isCollapsed && (
                      <span
                        style={{
                          marginLeft: '6px',
                          fontSize: '11.5px',
                          fontWeight: 400,
                          color: 'var(--color-text-muted)',
                        }}
                      >
                        （已折叠 {node.children!.length} 节）
                      </span>
                    )}
                  </span>

                  {mergedScores.length > 0 && (
                    <span
                      className="bm-badge bm-badge-success"
                      title={`关联评分项：${mergedScores.join('、')}`}
                      style={{
                        maxWidth: isMobile ? '100%' : '240px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        height: '22px',
                        fontSize: '11.5px',
                      }}
                    >
                      <Target size={11} style={{ flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {mergedScores[0]}
                        {mergedScores.length > 1 ? ` 等${mergedScores.length}项` : ''}
                      </span>
                    </span>
                  )}

                  {node.page_target && (
                    <span
                      className="bm-badge bm-badge-neutral"
                      style={{
                        height: '22px',
                        fontSize: '11.5px',
                        fontVariantNumeric: 'tabular-nums',
                        flexShrink: 0,
                      }}
                    >
                      ~{node.page_target}页
                    </span>
                  )}

                  <div className="bm-outline-actions">
                    <button
                      type="button"
                      disabled={siblingIndex === 0}
                      onClick={() => handleMoveOutlineNode(node.id, -1)}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{ width: '24px', height: '24px' }}
                      title="上移"
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      disabled={siblingIndex >= siblingCount - 1}
                      onClick={() => handleMoveOutlineNode(node.id, 1)}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{ width: '24px', height: '24px' }}
                      title="下移"
                    >
                      <ArrowDown size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        flushInlineOutlineEdit();
                        setEditingNode(node.id);
                        setEditText(node.title);
                      }}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{ width: '26px', height: '26px' }}
                      title="重命名章节"
                    >
                      <Edit3 size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const childId = `new_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
                        const child: OutlineNode = {
                          id: childId,
                          title: '新子章节',
                          level: node.level + 1,
                          children: [],
                          status: 'pending',
                        };
                        setCollapsedOutlineIds((prev) => ({ ...prev, [node.id]: false }));
                        setOutlineNodes((prev) => addChildNode(prev, node.id, child));
                        setOutlineDirty(true);
                        setEditingNode(childId);
                        setEditText('新子章节');
                      }}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      style={{ width: '26px', height: '26px' }}
                      title="添加子章节"
                    >
                      <Plus size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = removeNode(outlineNodes, node.id);
                        setOutlineNodes(next);
                        if (next.length === 0) {
                          setOutlineResult(null);
                          setOutlineBasis(null);
                        }
                        setOutlineDirty(true);
                      }}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon bm-outline-delete-btn"
                      style={{ width: '26px', height: '26px' }}
                      title="删除章节"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </>
              )}
            </div>

            {hasChildren && !isCollapsed && (
              <div
                style={{
                  marginLeft: isMobile ? '10px' : '19px',
                  paddingLeft: isMobile ? '8px' : '12px',
                  borderLeft: '1px solid var(--color-border)',
                  marginTop: '2px',
                  marginBottom: '4px',
                }}
              >
                <SortableContext
                  items={node.children!.map((c) => c.id)}
                  strategy={verticalListSortingStrategy}
                >
                  {node.children!.map((child, cIdx) =>
                    renderOutlineNode(child, depth + 1, cIdx, node.children!.length),
                  )}
                </SortableContext>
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
        pipelineGates.length > 0 ? pipelineGates : gates,
        pipelineResumeStage,
        currentProjectWorkflow,
      ),
    [inferPipelineStartStage, pipelineGates, gates, pipelineResumeStage, currentProjectWorkflow],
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
    if (!selectedProjectId) return;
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
    try {
      await generateApi.approvePipelineGate(projectId, stage, pipelineGateNotes[stage] || '');
      if (isStale()) return;
      await Promise.all([loadPipelineGates(projectId), loadGates(projectId)]);
      if (isStale()) return;
      setPipelineMsg({
        type: 'success',
        text: `已确认「${getPipelineGateLabel(stage)}」通过，可点击上方继续按钮推进下一阶段`,
      });
    } catch (e: unknown) {
      if (isStale()) return;
      setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '确认阶段审核失败') });
    }
  };

  const handleResetPipelineGates = async (stage?: string) => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const reqSeq = projectSeqRef.current;
    const isStale = () =>
      reqSeq !== projectSeqRef.current || selectedProjectIdRef.current !== projectId;
    setPipelineMsg(null);
    try {
      const stagesToReset = stage
        ? [stage]
        : (pipelineGates.length > 0 ? pipelineGates : gates)
            .filter((g) => g.status === 'confirmed')
            .map((g) => g.stage);
      if (stagesToReset.length === 0) {
        setPipelineMsg({ type: 'info', text: '当前所有审核节点均处于待审核状态，无需重置' });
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
      await loadGates(projectId);
      if (isStale()) return;
      setPipelineMsg({
        type: 'info',
        text: stage
          ? `已将「${getPipelineGateLabel(stage)}」重置为待审核`
          : `已重置 ${stagesToReset.length} 个阶段审核状态`,
      });
    } catch (e: unknown) {
      if (isStale()) return;
      setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '重置阶段审核失败') });
    }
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

  const handleRunChapterExpand = async (modeOverride?: 'expand' | 'polish' | 'condense' | 'quantify') => {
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

    const targetMode = modeOverride || expandMode;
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
      const targetNum = parseInt(expandTargetWords, 10);
      const res = await generateApi.expandChapter(
        projectId,
        reqChapterId,
        {
          mode: targetMode,
          ...(selectionText ? { selection: selectionText } : {}),
          ...(expandInstruction.trim() ? { instruction: expandInstruction.trim() } : {}),
          ...(Number.isFinite(targetNum) && targetNum > 0 ? { target_words: targetNum } : {}),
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
      setExpandLoading(false);
    } catch (e: unknown) {
      if (isStale()) return;
      setError(getApiErrorMessage(e, 'AI 章节精修失败'));
      setExpandLoading(false);
    }
  };

  const handleApplyExpandPreview = async () => {
    if (!selectedProjectId || !selectedChapterId || !expandPreview?.revised) return;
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
        expandSelectionRange &&
        expandSelectionRange.start >= 0 &&
        expandSelectionRange.end <= streamContent.length &&
        expandSelectionRange.start < expandSelectionRange.end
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
        setContentDirty(false);
        setExpandPreview(null);
        setExpandSelectionRange(null);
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
  const confirmedGatesCount = gates.filter((g) => g.status === 'confirmed').length;

  return (
    <div className="bm-page">
      <div style={{ marginBottom: '-16px' }}>
        <StepHeader
          step={2}
          title="投标生成"
          subtitle="大纲编排、评分覆盖诊断与章节正文生成"
          color="#059669"
          nextPath="/export"
          nextLabel="下一步：标书导出"
        />
      </div>

      <PageHelpGuide id="generate-help-guide" moduleKey="generate" />

      {!selectedProjectId && (
        <div className="bm-callout bm-callout-warning" style={{ alignItems: 'center' }}>
          <AlertTriangle size={16} style={{ flexShrink: 0 }} />
          <span>请先在顶部选择或新建投标项目。</span>
        </div>
      )}

      {/* 统一工作台阶段切换器 + 右侧全流程自动生成入口 */}
      <div className="bm-toolbar">
        <div
          className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
          role="tablist"
          aria-label="投标生成工作阶段"
          style={isMobile ? { maxWidth: '100%' } : undefined}
        >
          <Tooltip
            title="编排标书目录"
            content="生成或拖动调整标书目录，并核对评分项是否漏项。"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeSection === 'outline'}
              onClick={() => requestSectionChange('outline')}
              className={`bm-segmented-item ${activeSection === 'outline' ? 'is-active' : ''}`}
            >
              <ListTree size={14} />
              <span>① 编排标书目录</span>
              {liveCoverageRate !== null && (
                <span
                  className="bm-tab-count"
                  style={
                    activeSection !== 'outline'
                      ? liveCoverageRate >= 90
                        ? { background: 'var(--color-success-light)', color: 'var(--color-success)' }
                        : { background: 'var(--color-warning-light)', color: 'var(--color-warning-hover)' }
                      : undefined
                  }
                >
                  覆盖 {liveCoverageRate}%
                </span>
              )}
            </button>
          </Tooltip>

          <Tooltip
            title="撰写章节正文"
            content={
              !chaptersLoading && chapters.length === 0 && activeSection !== 'generate'
                ? '请先保存标书目录后再撰写正文。'
                : '逐章或批量生成、改写、精修正文并配置插图。'
            }
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeSection === 'generate'}
              disabled={!chaptersLoading && chapters.length === 0 && activeSection !== 'generate'}
              onClick={() => requestSectionChange('generate')}
              className={`bm-segmented-item ${activeSection === 'generate' ? 'is-active' : ''}`}
              style={{
                cursor: !chaptersLoading && chapters.length === 0 && activeSection !== 'generate' ? 'not-allowed' : 'pointer',
                opacity: !chaptersLoading && chapters.length === 0 && activeSection !== 'generate' ? 0.52 : 1,
              }}
            >
              {chaptersLoading && chapters.length === 0 ? (
                <Loader2 size={13} className="animate-spin" />
              ) : chapters.length === 0 && activeSection !== 'generate' ? (
                <Lock size={13} />
              ) : (
                <PenTool size={14} />
              )}
              <span>② 撰写章节正文</span>
              {chapters.length > 0 && (
                <span className="bm-tab-count">
                  {completedChaptersCount}/{chapters.length} 章
                </span>
              )}
            </button>
          </Tooltip>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <Tooltip
            title="全流程自动生成"
            content="自动连续完成「招标解读 → 生成目录 → 批量写正文 → 合规自检」，可选每阶段暂停人工复核。"
          >
            <button
              type="button"
              onClick={() => {
                setShowPipelinePanel((prev) => !prev);
                if (selectedProjectId) void loadPipelineGates(selectedProjectId);
              }}
              disabled={!selectedProjectId}
              className={`bm-btn bm-btn-sm ${showPipelinePanel ? 'bm-btn-primary' : 'bm-btn-soft'}`}
            >
              <Workflow size={13} />
              <span>全流程自动生成</span>
              {pipelineRunning && <Loader2 size={12} className="animate-spin" />}
            </button>
          </Tooltip>
        </div>
      </div>

      {chaptersError && selectedProjectId && (activeSection !== 'generate' || chapters.length > 0) && (
        <div
          className="bm-callout bm-callout-danger"
          style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <AlertTriangle size={15} style={{ flexShrink: 0 }} />
            <span>加载章节列表失败：{chaptersError}</span>
          </div>
          <button
            type="button"
            disabled={chaptersLoading}
            onClick={() => void loadChapters(selectedProjectId)}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <RefreshCw size={12} className={chaptersLoading ? 'animate-spin' : ''} />
            重试加载
          </button>
        </div>
      )}

      {/* 全流程自动生成抽屉面板 */}
      {showPipelinePanel && selectedProjectId && (
        <section
          aria-label="全流程自动生成"
          className="bm-card bm-card-pad"
          style={{ border: '1.5px solid var(--color-primary-border)', background: '#fbfdff' }}
        >
          <div className="bm-card-header" style={{ marginBottom: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <Workflow size={16} color="var(--color-primary)" />
                <span>全流程自动生成</span>
              </h3>
              <span className="bm-badge bm-badge-primary">解读 → 生成目录 → 批量写正文 → 合规自检</span>
            </div>
            <div className="bm-filter-bar">
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={!pipelineSkipGates}
                  onChange={(e) => setPipelineSkipGates(!e.target.checked)}
                  style={{ accentColor: 'var(--color-primary)' }}
                />
                <span>每完成一阶段暂停，经人工确认后再继续</span>
              </label>
              <button
                type="button"
                disabled={pipelineRunning}
                onClick={() => void handleStartPipeline()}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                {pipelineRunning ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
                <span>
                  {pipelineRunning
                    ? '自动生成中...'
                    : nextPipelineStartStage === 'interpret'
                      ? '开始全流程自动生成'
                      : `从「${getPipelineStageLabel(nextPipelineStartStage)}」继续自动生成`}
                </span>
              </button>
              {(!pipelineSkipGates || Boolean(pipelineResumeStage)) && (
                <button
                  type="button"
                  disabled={pipelineRunning}
                  onClick={() => void handleResetPipelineGates()}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <RotateCcw size={12} />
                  <span>重置审核</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowPipelinePanel(false)}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                title="收起面板"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div
            style={{
              fontSize: '12.5px',
              color: 'var(--color-text-secondary)',
              lineHeight: 1.6,
              padding: '8px 12px',
              borderRadius: '8px',
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              marginBottom: '12px',
            }}
          >
            <strong style={{ color: 'var(--color-text)' }}>适用场景：</strong>
            适合想一次性快速出标书初稿时使用——系统会从当前未完成步骤起，连续推进目录编排、全书正文撰写与合规自检。
            若希望精雕细琢，可不点此按钮，直接在下方「① 编排标书目录」和「② 撰写章节正文」分步操作；如需每步把关，勾选右侧「每完成一阶段暂停」即可逐项人工审核放行。
          </div>

          {pipelineProgress && (
            <div style={{ marginBottom: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12.5px', marginBottom: '4px' }}>
                <span style={{ color: 'var(--color-text-body)', fontWeight: 500 }}>{pipelineProgress.message}</span>
                <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>{pipelineProgress.progress}%</span>
              </div>
              <div style={{ height: '6px', background: 'var(--color-surface-muted)', borderRadius: '999px', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${Math.min(100, Math.max(4, pipelineProgress.progress))}%`,
                    height: '100%',
                    background: 'var(--color-primary)',
                    transition: 'width 0.3s ease',
                  }}
                />
              </div>
            </div>
          )}

          {pipelineMsg && (
            <div
              className={`bm-callout ${
                pipelineMsg.type === 'success'
                  ? 'bm-callout-success'
                  : pipelineMsg.type === 'error'
                    ? 'bm-callout-danger'
                    : 'bm-callout-info'
              }`}
              style={{ marginBottom: !pipelineSkipGates || Boolean(pipelineResumeStage) ? '12px' : 0, padding: '9px 12px' }}
            >
              <span>{pipelineMsg.text}</span>
            </div>
          )}

          {(!pipelineSkipGates || Boolean(pipelineResumeStage)) && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '10px' }}>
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
                    key={g.stage}
                    style={{
                      padding: '11px 13px',
                      borderRadius: '9px',
                      border: `1px solid ${isConfirmed ? 'var(--color-success-border)' : 'var(--color-border)'}`,
                      background: isConfirmed ? '#f7fdf9' : 'var(--color-surface)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                        {getPipelineGateLabel(g.stage, g.label)}
                      </span>
                      <span className={`bm-badge ${isConfirmed ? 'bm-badge-success' : 'bm-badge-warning'}`}>
                        {isConfirmed ? '已通过' : '待审核'}
                      </span>
                    </div>
                    {isConfirmed ? (
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          onClick={() => void handleResetPipelineGates(g.stage)}
                          className="bm-btn bm-btn-ghost bm-btn-sm"
                          style={{ height: '24px', fontSize: '11.5px' }}
                        >
                          <RotateCcw size={11} />
                          <span>重置</span>
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <input
                          type="text"
                          value={pipelineGateNotes[g.stage] || ''}
                          onChange={(e) => setPipelineGateNotes((prev) => ({ ...prev, [g.stage]: e.target.value }))}
                          placeholder="审核意见（可选）"
                          className="bm-input bm-input-sm"
                          style={{ flex: 1, height: '28px', fontSize: '12px' }}
                        />
                        <button
                          type="button"
                          onClick={() => void handleApprovePipelineGate(g.stage)}
                          className="bm-btn bm-btn-soft bm-btn-sm"
                          style={{ height: '28px', flexShrink: 0 }}
                        >
                          <Check size={12} />
                          <span>批准通过</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 1: ① 大纲编排与评分覆盖（三区职责分层：顶栏状态推进 / 核对诊断条 / 目录树贴身工具栏）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'outline' && (() => {
        const hasUnsavedOutline = outlineDirty || Boolean(editingNode);
        const templateDrawerPanel = showTemplateDrawer ? (
          <div
            style={{
              padding: '14px 16px',
              background: 'var(--color-surface-subtle)',
              borderBottom: outlineNodes.length > 0 ? '1px solid var(--color-border)' : undefined,
              border: outlineNodes.length === 0 ? '1px solid var(--color-border)' : undefined,
              borderRadius: outlineNodes.length === 0 ? '10px' : 0,
              marginBottom: outlineNodes.length === 0 ? '14px' : 0,
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: '10px',
                marginBottom: '8px',
              }}
            >
              <div>
                <div
                  style={{
                    fontSize: '13.5px',
                    fontWeight: 600,
                    color: 'var(--color-text)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Layers size={15} color="var(--color-primary)" />
                  常用标书分册模板
                </div>
                <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px', lineHeight: 1.5 }}>
                  快速补全标书常见分册骨架：点击<strong>「追加到末尾」</strong>会在现有目录后新增这些章节，点击<strong>「替换目录」</strong>会清空当前目录并改用该模板（均会自动保存）。
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowTemplateDrawer(false)}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                title="收起"
              >
                <X size={15} />
              </button>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 230px), 1fr))',
                gap: '10px',
                marginTop: '12px',
              }}
            >
              {STRUCTURE_TEMPLATES.map((tpl) => {
                const isAppending = structureLoadingKey === `${tpl.key}:append`;
                const isReplacing = structureLoadingKey === `${tpl.key}:replace`;
                const busy = structureLoadingKey !== null;
                return (
                  <div
                    key={tpl.key}
                    style={{
                      padding: '12px 14px',
                      background: 'var(--color-surface)',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                      boxShadow: 'var(--shadow-xs)',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      gap: '10px',
                    }}
                  >
                    <div>
                      <div
                        style={{
                          fontWeight: 600,
                          fontSize: '13px',
                          color: 'var(--color-text)',
                          marginBottom: '4px',
                        }}
                      >
                        {tpl.label}
                      </div>
                      <div
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-secondary)',
                          lineHeight: 1.45,
                        }}
                      >
                        {tpl.desc}
                      </div>
                      <div
                        style={{
                          fontSize: '11.5px',
                          color: 'var(--color-text-muted)',
                          marginTop: '6px',
                          lineHeight: 1.45,
                        }}
                      >
                        含：{tpl.examples}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button
                        type="button"
                        disabled={busy || !selectedProjectId}
                        onClick={() => void handleApplyStructureTemplate(tpl.key, 'append')}
                        className="bm-btn bm-btn-soft bm-btn-sm"
                        style={{ flex: 1, height: '28px', padding: '0 8px' }}
                      >
                        {isAppending ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Plus size={12} />
                        )}
                        {isAppending ? '追加中...' : '追加到末尾'}
                      </button>
                      <button
                        type="button"
                        disabled={busy || !selectedProjectId}
                        onClick={() => void handleApplyStructureTemplate(tpl.key, 'replace')}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                        style={{ height: '28px', padding: '0 8px' }}
                      >
                        {isReplacing ? '替换中...' : '替换目录'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : null;

        return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* Card 1: 大纲编排工作区 */}
          <div className="bm-card bm-card-pad">
            {/* Zone 1: 顶部极简标题栏（按当前状态最多展示 2 个主操作，不再堆砌 7 个控件） */}
            <div className="bm-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 className="bm-section-title">
                  <ListTree size={16} color="var(--color-primary)" />
                  标书大纲编排
                </h3>
                {outlineNodes.length > 0 && (
                  <span
                    className="bm-badge bm-badge-neutral"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {outlineNodes.length} 个一级章 · 共 {countOutlineNodes(outlineNodes)} 节
                  </span>
                )}
                {hasUnsavedOutline ? (
                  <span className="bm-badge bm-badge-warning">有未保存修改</span>
                ) : outlineNodes.length > 0 && chapters.length > 0 ? (
                  <span className="bm-badge bm-badge-success">
                    <CheckCircle2 size={11} /> 已同步
                  </span>
                ) : null}
              </div>

              <div className="bm-filter-bar">
                {outlineNodes.length === 0 ? (
                  <>
                    <Tooltip
                      title="目录生成方式"
                      content="按招标评分项生成可确保每项打分点都有对应章节；按通用结构生成适合无评分表的项目。"
                    >
                      <select
                        value={outlineMode}
                        onChange={(e) => setOutlineMode(e.target.value)}
                        className="bm-select bm-select-sm"
                        style={{
                          width: isMobile ? '100%' : 'auto',
                          minWidth: isMobile ? 0 : '188px',
                          maxWidth: '100%',
                        }}
                      >
                        <option value="aligned">按招标评分项生成目录（推荐）</option>
                        <option value="free">按通用标书结构生成</option>
                      </select>
                    </Tooltip>
                    <button
                      type="button"
                      onClick={() => void handleGenerateOutline()}
                      disabled={loading || !selectedProjectId}
                      className="bm-btn bm-btn-primary bm-btn-sm"
                    >
                      {loading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                      {loading ? '生成中...' : 'AI 生成目录'}
                    </button>
                  </>
                ) : hasUnsavedOutline ? (
                  <>
                    {(hasSavedOutline || chapters.length > 0) && selectedProjectId && (
                      <button
                        type="button"
                        onClick={() => void loadOutline(selectedProjectId, true)}
                        disabled={outlineSaving || loading}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        <RotateCcw size={13} />
                        放弃修改
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleSaveOutline}
                      disabled={outlineSaving || !selectedProjectId}
                      className="bm-btn bm-btn-primary bm-btn-sm"
                    >
                      {outlineSaving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                      {outlineSaving ? '保存中...' : '保存目录修改'}
                    </button>
                  </>
                ) : (
                  <>
                    <Tooltip
                      title="按意见重写 / 重新生成目录"
                      content="输入修改意见，AI 将基于当前目录与招标要求定向重写大纲；不填意见也可直接重新生成目录。"
                    >
                      <button
                        type="button"
                        onClick={() => setShowRegenBar((v) => !v)}
                        disabled={loading || !selectedProjectId}
                        className={`bm-btn bm-btn-sm ${showRegenBar ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                      >
                        {loading ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                        <span>
                          {loading
                            ? outlineRewriteRunning
                              ? '重写中...'
                              : '生成中...'
                            : '按意见重写 / 重生成'}
                        </span>
                        {!loading && outlineFeedback.trim() && (
                          <span
                            aria-hidden="true"
                            style={{
                              width: '6px',
                              height: '6px',
                              borderRadius: '50%',
                              background: 'var(--color-primary)',
                            }}
                          />
                        )}
                        {!loading && (showRegenBar ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
                      </button>
                    </Tooltip>
                    {chapters.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => requestSectionChange('generate')}
                        className="bm-btn bm-btn-primary bm-btn-sm"
                      >
                        进入撰写正文 <ArrowRight size={13} />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleSaveOutline}
                        disabled={outlineSaving || !selectedProjectId}
                        className="bm-btn bm-btn-primary bm-btn-sm"
                      >
                        {outlineSaving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                        {outlineSaving ? '保存中...' : '保存并同步目录'}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* 按需展开的「按意见重写大纲 / 重新生成目录」内联面板（参考正文侧按意见重写交互） */}
            {showRegenBar && outlineNodes.length > 0 && !hasUnsavedOutline && (
              <div
                style={{
                  marginBottom: '12px',
                  padding: '14px 16px',
                  borderRadius: '10px',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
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
                    flexWrap: 'wrap',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <RefreshCw size={14} color="var(--color-primary)" />
                    <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                      按意见重写大纲 / 重新生成目录
                    </span>
                    <select
                      value={outlineMode}
                      disabled={loading}
                      onChange={(e) => setOutlineMode(e.target.value)}
                      className="bm-select bm-select-sm"
                      style={{
                        width: isMobile ? '100%' : 'auto',
                        minWidth: isMobile ? 0 : '188px',
                        maxWidth: '100%',
                      }}
                    >
                      <option value="aligned">按招标评分项生成目录（推荐）</option>
                      <option value="free">按通用标书结构生成</option>
                    </select>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    {outlineFeedback.trim() && (
                      <button
                        type="button"
                        onClick={() => setOutlineFeedback('')}
                        disabled={loading}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                      >
                        清空
                      </button>
                    )}
                    {outlineFeedback.trim() ? (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleGenerateOutline({ feedback: '' })}
                          disabled={loading || !selectedProjectId}
                          title="忽略上方修改意见，按所选模式直接重新生成全新目录"
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <Sparkles size={12} />
                          <span>直接重新生成目录</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleGenerateOutline({ feedback: outlineFeedback.trim() })}
                          disabled={loading || !selectedProjectId}
                          title="基于当前已有目录与招标要求，严格落实您的修改意见重写大纲"
                          className="bm-btn bm-btn-primary bm-btn-sm"
                        >
                          <RefreshCw size={12} />
                          <span>按意见重写大纲</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleGenerateOutline({ feedback: '' })}
                        disabled={loading || !selectedProjectId}
                        title="未填写修改意见，将按所选模式直接重新生成完整目录"
                        className="bm-btn bm-btn-primary bm-btn-sm"
                      >
                        <Sparkles size={12} />
                        <span>直接重新生成目录</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowRegenBar(false)}
                      className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                      title="收起面板"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {/* 贴合标书大纲场景的快捷修改建议胶囊 */}
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {QUICK_OUTLINE_REVISION_CHIPS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      disabled={loading}
                      onClick={() => handleAppendOutlineFeedbackChip(chip)}
                      className="bm-quick-chip"
                      style={{ padding: '4px 10px', fontSize: '12px', gap: '4px' }}
                    >
                      <Plus size={11} />
                      <span>{chip}</span>
                    </button>
                  ))}
                </div>

                <textarea
                  rows={2}
                  value={outlineFeedback}
                  disabled={loading}
                  onChange={(e) => setOutlineFeedback(e.target.value)}
                  placeholder="输入大纲修改意见（留空则直接重新生成），例如：增加应急心理干预与驻场服务方案章节；精简三级子目录层级，突出售后服务与培训体系..."
                  className="bm-textarea"
                  style={{ minHeight: '68px' }}
                />

                <div
                  style={{
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <Info size={12} style={{ flexShrink: 0 }} />
                  <span>
                    {outlineFeedback.trim()
                      ? '将基于当前目录基线与招标评分要求，逐条落实修改意见并覆盖现有目录（不丢失实质性响应与评分项覆盖）。'
                      : '未填意见时将直接按招标文件重新生成全新目录并覆盖当前目录结构；点击上方快捷标签或输入意见即可定向重写。'}
                  </span>
                </div>
              </div>
            )}

            {/* 大纲生成 / 按意见重写实时进度提示条 */}
            {loading && (
              <div
                className="bm-callout bm-callout-info"
                style={{ alignItems: 'center', padding: '9px 12px', marginBottom: '12px', gap: '8px' }}
              >
                <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                <span>
                  {generatingProgress ||
                    (outlineRewriteRunning
                      ? '正在按修改意见重写标书大纲，请耐心等待...'
                      : '正在生成标书大纲，请耐心等待...')}
                </span>
              </div>
            )}

            {outlineSaveMsg && (
              <div
                className={`bm-callout ${
                  outlineSaveMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'
                }`}
                style={{ alignItems: 'center', padding: '9px 12px', marginBottom: '14px' }}
              >
                {outlineSaveMsg.type === 'success' ? (
                  <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                ) : (
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                )}
                <span>{outlineSaveMsg.text}</span>
              </div>
            )}

            {/* 标准目录骨架后台异步生成实时进度条 */}
            {structureProgress && (
              <div
                className="bm-callout bm-callout-info"
                style={{
                  marginBottom: '12px',
                  flexDirection: 'column',
                  alignItems: 'stretch',
                  gap: '8px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                    <span style={{ fontWeight: 600 }}>
                      正在应用「{structureProgress.label}」
                    </span>
                    <span style={{ fontSize: '12.5px', opacity: 0.9 }}>
                      {structureProgress.message}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                    <span style={{ fontSize: '12px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                      {structureProgress.progress}%
                      {structureProgress.elapsed > 0 ? ` · ${structureProgress.elapsed}s` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCancelStructureTask()}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                      style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                    >
                      <Square size={10} /> 取消
                    </button>
                  </div>
                </div>
                <div
                  style={{
                    height: '5px',
                    background: 'rgba(37, 99, 235, 0.14)',
                    borderRadius: '999px',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.min(100, Math.max(8, structureProgress.progress))}%`,
                      height: '100%',
                      background: 'var(--color-primary)',
                      borderRadius: '999px',
                      transition: 'width 0.3s ease',
                    }}
                  />
                </div>
              </div>
            )}

            {/* 大纲调整后的覆盖率过期提示 */}
            {(outlineCoverageStale || outlineDirty) && outlineNodes.length > 0 && coverageStatus !== 'loading' && (
              <div
                className="bm-callout bm-callout-info"
                style={{
                  marginBottom: '12px',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '8px',
                  padding: '9px 12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                  <Info size={14} style={{ flexShrink: 0 }} />
                  <span>目录已调整，请点击右上角「保存目录修改」同步至正文页，或重新核对评分覆盖率。</span>
                </div>
                {selectedProjectId && (
                  <button
                    type="button"
                    disabled={coverageSyncing}
                    onClick={() => void evaluateCoverage(selectedProjectId, outlineNodes, false, false)}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                  >
                    <RefreshCw size={12} /> 重新核对覆盖率
                  </button>
                )}
              </div>
            )}

            {/* 评分项漏项核对（防丢分检查）：置于目录树上方，生成大纲后首屏立即可见 */}
            {selectedProjectId &&
              (outlineNodes.length > 0 ||
                Boolean(scoreCoverage) ||
                coverageStatus === 'loading' ||
                coverageStatus === 'no_matrix' ||
                coverageStatus === 'error') && (
                <div style={{ marginBottom: '12px' }}>
                  {scoreCoverage ? (
                    <ScoreCoveragePanel
                      scoreCoverage={scoreCoverage}
                      outlineNodes={outlineNodes}
                      syncing={coverageSyncing}
                      feedbackMsg={coverageFeedbackMsg}
                      onAddSectionToOutline={handleAddCoverageSection}
                      onAddAllUncovered={handleAddAllUncoveredSections}
                      onRecheck={() => void evaluateCoverage(selectedProjectId, outlineNodes, false, false)}
                      rechecking={coverageStatus === 'loading'}
                    />
                  ) : coverageStatus === 'loading' ? (
                    <div
                      className="bm-callout bm-callout-info"
                      style={{ alignItems: 'center', padding: '9px 12px', gap: '8px' }}
                    >
                      <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                      <span>正在对照招标评分表核对目录漏项...</span>
                    </div>
                  ) : coverageStatus === 'no_matrix' ? (
                    <div
                      className="bm-callout bm-callout-info"
                      style={{
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '8px',
                        padding: '9px 12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 280px' }}>
                        <Info size={15} style={{ flexShrink: 0 }} />
                        <span>
                          {coverageInfoMsg || '暂未提取评分细则，完成「招标解读」后将自动核对目录漏项。'}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => navigate('/interpret')}
                        className="bm-btn bm-btn-soft bm-btn-sm"
                      >
                        去「招标解读」提取评分细则 <ArrowRight size={12} />
                      </button>
                    </div>
                  ) : coverageStatus === 'error' ? (
                    <div
                      className="bm-callout bm-callout-warning"
                      style={{
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '8px',
                        padding: '9px 12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                        <span>{coverageInfoMsg || '评分漏项核对暂时不可用，请稍后重试'}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void evaluateCoverage(selectedProjectId, outlineNodes, false, false)}
                        disabled={coverageSyncing}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        <RefreshCw size={12} /> 重新核对
                      </button>
                    </div>
                  ) : null}
                </div>
              )}

            {/* 补充条款与格式查漏提醒（已有上方评分核对时不再重复展示评分项） */}
            {outlineRootCoverage && (() => {
              const unmappedSp = !scoreCoverage && Array.isArray(outlineRootCoverage.unmapped_sp) ? outlineRootCoverage.unmapped_sp : [];
              const unmappedReq = Array.isArray(outlineRootCoverage.unmapped_req) ? outlineRootCoverage.unmapped_req : [];
              const formatMissing = Array.isArray(outlineRootCoverage.format_missing) ? outlineRootCoverage.format_missing : [];
              if (unmappedSp.length === 0 && unmappedReq.length === 0 && formatMissing.length === 0) {
                return null;
              }
              const summaryParts: string[] = [];
              if (unmappedSp.length > 0) summaryParts.push(`未对应评分项 ${unmappedSp.length} 项`);
              if (unmappedReq.length > 0) summaryParts.push(`未对应 ★/强制条款 ${unmappedReq.length} 项`);
              if (formatMissing.length > 0) summaryParts.push(`疑似缺失标书组成 ${formatMissing.length} 项`);
              return (
                <details
                  className="bm-callout bm-callout-warning"
                  style={{ marginBottom: '12px', display: 'block', padding: '9px 12px' }}
                >
                  <summary
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontWeight: 600,
                      fontSize: '12.5px',
                      cursor: 'pointer',
                      userSelect: 'none',
                      listStyle: 'none',
                    }}
                  >
                    <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                    <span>
                      强制条款与组成查漏提醒：{summaryParts.join(' · ')}（点击展开明细）
                    </span>
                  </summary>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '8px', paddingLeft: '20px' }}>
                    {unmappedSp.length > 0 && (
                      <div style={{ fontSize: '12px', lineHeight: 1.55 }}>
                        <strong>尚未对应的评分项（{unmappedSp.length}）：</strong>
                        {unmappedSp
                          .slice(0, 6)
                          .map((x) => (typeof x === 'string' ? x : String((x as Record<string, unknown>).item || (x as Record<string, unknown>).sp_id || JSON.stringify(x))))
                          .join('、')}
                      </div>
                    )}
                    {unmappedReq.length > 0 && (
                      <div style={{ fontSize: '12px', lineHeight: 1.55 }}>
                        <strong>尚未对应的 ★/强制条款（{unmappedReq.length}）：</strong>
                        {unmappedReq
                          .slice(0, 6)
                          .map((x) => (typeof x === 'string' ? x : String((x as Record<string, unknown>).clause_no || (x as Record<string, unknown>).req_id || JSON.stringify(x))))
                          .join('、')}
                      </div>
                    )}
                    {formatMissing.length > 0 && (
                      <div style={{ fontSize: '12px', lineHeight: 1.55 }}>
                        <strong>可能缺失的标书必备组成（{formatMissing.length}）：</strong>
                        {formatMissing
                          .slice(0, 6)
                          .map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
                          .join('、')}
                      </div>
                    )}
                  </div>
                </details>
              );
            })()}

            {/* Zone 3: 大纲树容器（自带贴身结构工具栏 + 末尾新增行，避免所有操作堆在页面顶栏） */}
            {outlineNodes.length > 0 ? (
              <div
                style={{
                  border: '1px solid var(--color-border)',
                  borderRadius: '10px',
                  overflow: 'hidden',
                  background: 'var(--color-surface)',
                }}
              >
                {/* 目录树贴身子工具栏：常用模板 / 添加章节 / 折叠展开子节 */}
                <div
                  style={{
                    padding: '8px 12px',
                    background: 'var(--color-surface-subtle)',
                    borderBottom: '1px solid var(--color-border)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                    章节结构
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <Tooltip
                      title="常用章节模板"
                      content="内置商务、技术、实施、报价、资质 5 套常见标书分册模板，可一键追加到当前目录或替换整个目录。"
                    >
                      <button
                        type="button"
                        onClick={() => setShowTemplateDrawer((v) => !v)}
                        disabled={!selectedProjectId}
                        className={`bm-btn bm-btn-sm ${
                          showTemplateDrawer ? 'bm-btn-soft' : 'bm-btn-secondary'
                        }`}
                        style={{ height: '26px', padding: '0 9px', fontSize: '12px' }}
                      >
                        <Layers size={12} />
                        常用章节模板
                        {showTemplateDrawer ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      onClick={handleAddRootOutlineNode}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                      style={{ height: '26px', padding: '0 9px', fontSize: '12px' }}
                    >
                      <Plus size={12} /> 添加章节
                    </button>
                    {outlineParentIds.length > 0 && (
                      <button
                        type="button"
                        onClick={handleToggleAllOutlineCollapse}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                        style={{ height: '26px', padding: '0 8px', fontSize: '12px' }}
                        title={allOutlineCollapsed ? '展开全部子章节' : '折叠全部子章节'}
                      >
                        {allOutlineCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                        {allOutlineCollapsed ? '展开子节' : '折叠子节'}
                      </button>
                    )}
                  </div>
                </div>

                {/* 点击「常用章节模板」直接在此处展开，所见即所得 */}
                {templateDrawerPanel}

                <div style={{ padding: '8px' }}>
                  <DndContext
                    sensors={outlineSensors}
                    collisionDetection={closestCenter}
                    onDragEnd={handleOutlineDragEnd}
                  >
                    <SortableContext
                      items={outlineNodes.map((n) => n.id)}
                      strategy={verticalListSortingStrategy}
                    >
                      {outlineNodes.map((node, idx) =>
                        renderOutlineNode(node, 0, idx, outlineNodes.length),
                      )}
                    </SortableContext>
                  </DndContext>

                  {/* 目录末尾就地新增入口 */}
                  <button
                    ref={outlineBottomAddRef}
                    type="button"
                    onClick={handleAddRootOutlineNode}
                    style={{
                      marginTop: '8px',
                      width: '100%',
                      padding: '8px 12px',
                      borderRadius: '8px',
                      border: '1px dashed var(--color-border-strong)',
                      background: 'var(--color-surface-subtle)',
                      color: 'var(--color-text-secondary)',
                      fontSize: '12.5px',
                      fontWeight: 500,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '6px',
                      transition: 'border-color var(--transition-fast), color var(--transition-fast)',
                    }}
                  >
                    <Plus size={13} />
                    <span>在目录末尾添加一级章节</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                {templateDrawerPanel}
                <div
                  className="bm-empty"
                  style={{
                    background: 'var(--color-surface-subtle)',
                    borderRadius: '10px',
                    border: '1px dashed var(--color-border-strong)',
                    gap: '10px',
                  }}
                >
                  <ListTree size={28} color="var(--color-text-muted)" />
                  <div style={{ fontSize: '13px', maxWidth: '540px', lineHeight: 1.6 }}>
                    {outlineResult
                      ? '目录解析结果为空，请点击「AI 生成目录」重试或手动添加章节'
                      : outlineDirty && (hasSavedOutline || chapters.length > 0)
                        ? '编辑区目录已清空（未保存），可重新加载已存目录或重新生成'
                        : '暂无标书目录，可点击「AI 生成目录」、手动添加或从常用模板快速套用'}
                  </div>
                  {selectedProjectId && (
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                      <button
                        type="button"
                        onClick={() => void handleGenerateOutline()}
                        disabled={loading}
                        className="bm-btn bm-btn-primary bm-btn-sm"
                      >
                        {loading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                        AI 生成目录
                      </button>
                      <button
                        type="button"
                        onClick={handleAddRootOutlineNode}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        <Plus size={13} />
                        添加章节
                      </button>
                      <button
                        type="button"
                        onClick={() => void loadOutline(selectedProjectId, true)}
                        disabled={loading}
                        className="bm-btn bm-btn-soft bm-btn-sm"
                      >
                        <RotateCcw size={13} />
                        重新加载已存目录
                      </button>
                      {!showTemplateDrawer && (
                        <button
                          type="button"
                          onClick={() => setShowTemplateDrawer(true)}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <Layers size={13} />
                          展开常用章节模板
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            {/* 底部折叠依据与长目录底端快捷推进（仅大纲较长时在底端重复推进/保存，短目录不冗余） */}
            {(outlineBasis || outlineNodes.length >= 6) && (
            <div className="bm-toolbar" style={{ marginTop: '14px' }}>
              <div style={{ display: 'flex', gap: '16px', alignItems: 'center', flexWrap: 'wrap' }}>
                {outlineBasis && (
                  <details>
                    <summary
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-primary)',
                        cursor: 'pointer',
                        userSelect: 'none',
                        fontWeight: 500,
                      }}
                    >
                      查看生成依据（{outlineBasis.mode === 'aligned' ? '按评分项生成' : '通用结构'} · 匹配{' '}
                      {outlineBasis.matchedCount} 项）
                    </summary>
                    <div
                      style={{
                        marginTop: '8px',
                        padding: '12px',
                        background: 'var(--color-surface-subtle)',
                        borderRadius: '8px',
                        border: '1px solid var(--color-border)',
                        maxWidth: '720px',
                      }}
                    >
                      {outlineBasis.scoringItems.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                          {outlineBasis.scoringItems.map((item, idx) => (
                            <div
                              key={idx}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                flexWrap: 'wrap',
                                gap: '8px',
                                fontSize: '12px',
                                padding: '5px 10px',
                                background: 'var(--color-surface)',
                                borderRadius: '6px',
                                border: '1px solid var(--color-border)',
                              }}
                            >
                              <span
                                style={{
                                  color: 'var(--color-success)',
                                  fontWeight: 600,
                                  minWidth: isMobile ? 0 : '120px',
                                }}
                              >
                                {item.item}
                              </span>
                              <span style={{ color: 'var(--color-text-muted)' }}>→</span>
                              <span style={{ color: 'var(--color-text-body)' }}>{String(item.score)}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                          通用结构或自定义目录：未绑定初始评分映射，请结合上方「评分项漏项核对」查漏补缺。
                        </div>
                      )}
                    </div>
                  </details>
                )}
              </div>

              {outlineNodes.length >= 6 && (
                hasUnsavedOutline ? (
                  <button
                    type="button"
                    onClick={handleSaveOutline}
                    disabled={outlineSaving || !selectedProjectId}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    {outlineSaving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                    {outlineSaving ? '保存中...' : '保存目录修改'}
                  </button>
                ) : chapters.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => requestSectionChange('generate')}
                    className="bm-btn bm-btn-soft bm-btn-sm"
                  >
                    目录就绪，进入「② 撰写章节正文」 <ArrowRight size={13} />
                  </button>
                ) : null
              )}
            </div>
            )}
          </div>
        </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 2: ② 章节正文生成与精修（左右双栏 Master-Detail 工作台）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'generate' && (
        <>
          {!selectedProjectId ? (
            <div className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
              <BookOpen size={32} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
              <div style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>
                请先在顶部选择项目
              </div>
            </div>
          ) : chaptersLoading && chapters.length === 0 ? (
            <div className="bm-card bm-empty" style={{ padding: '56px 24px', gap: '10px' }}>
              <Loader2 size={28} className="animate-spin" color="var(--color-primary)" />
              <div style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>
                正在加载章节列表...
              </div>
            </div>
          ) : chaptersError && chapters.length === 0 ? (
            <div className="bm-card bm-empty" style={{ padding: '56px 24px', gap: '12px' }}>
              <AlertTriangle size={32} color="var(--color-danger)" />
              <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)' }}>
                加载章节列表失败
              </div>
              <p
                style={{
                  fontSize: '13px',
                  color: 'var(--color-text-secondary)',
                  margin: 0,
                  maxWidth: '460px',
                  lineHeight: 1.6,
                }}
              >
                {chaptersError}
              </p>
              <button
                type="button"
                onClick={() => void loadChapters(selectedProjectId)}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <RefreshCw size={13} /> 重试加载章节
              </button>
            </div>
          ) : chapters.length === 0 ? (
            <div className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
              <BookOpen size={34} color="var(--color-text-muted)" style={{ marginBottom: '12px' }} />
              <div
                style={{
                  fontSize: '15px',
                  fontWeight: 600,
                  color: 'var(--color-text)',
                  marginBottom: '6px',
                }}
              >
                暂无章节列表
              </div>
              <p
                style={{
                  fontSize: '13px',
                  color: 'var(--color-text-secondary)',
                  marginBottom: '18px',
                  maxWidth: '460px',
                  lineHeight: 1.6,
                }}
              >
                请先在「① 大纲编排与评分覆盖」中生成并保存标书大纲。
              </p>
              <button
                type="button"
                onClick={() => setActiveSection('outline')}
                className="bm-btn bm-btn-primary"
              >
                前往「① 大纲编排与评分覆盖」 <ArrowRight size={14} />
              </button>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns:
                  isMobile || chapterSidebarCollapsed ? 'minmax(0, 1fr)' : '276px minmax(0, 1fr)',
                gap: isMobile ? '12px' : '16px',
                alignItems: 'start',
              }}
            >
              {/* 手机端目录遮罩层 */}
              {isMobile && mobileChapterDrawerOpen && (
                <div
                  aria-hidden="true"
                  onClick={() => setMobileChapterDrawerOpen(false)}
                  style={{
                    position: 'fixed',
                    inset: 0,
                    zIndex: 130,
                    background: 'rgba(15, 23, 42, 0.45)',
                    backdropFilter: 'blur(2px)',
                    WebkitBackdropFilter: 'blur(2px)',
                    animation: 'bmDrawerBackdropIn 160ms ease-out',
                  }}
                />
              )}

              {/* 左侧栏 (桌面 276px 可收起；手机端为固定全高抽屉浮层)：章节目录、生成模式与批量生成 */}
              {(isMobile ? mobileChapterDrawerOpen : !chapterSidebarCollapsed) && (
              <div
                className={isMobile ? undefined : 'bm-card'}
                role={isMobile ? 'dialog' : undefined}
                aria-modal={isMobile ? true : undefined}
                aria-label={isMobile ? '章节目录' : undefined}
                style={
                  isMobile
                    ? {
                        position: 'fixed',
                        top: 0,
                        left: 0,
                        bottom: 0,
                        zIndex: 131,
                        width: 'min(320px, 88vw)',
                        height: '100dvh',
                        background: 'var(--color-surface)',
                        borderRight: '1px solid var(--color-border)',
                        boxShadow: '0 20px 50px rgba(15, 23, 42, 0.24)',
                        display: 'flex',
                        flexDirection: 'column',
                        paddingBottom: 'env(safe-area-inset-bottom, 0px)',
                        overflow: 'hidden',
                        animation: 'bmDrawerSlideInLeft 190ms cubic-bezier(0.2, 0, 0, 1)',
                      }
                    : {
                        position: 'sticky',
                        top: '12px',
                        overflow: 'hidden',
                      }
                }
              >
                {/* 进度概览 + 主批量按钮 */}
                <div style={{ padding: '13px 14px 11px', display: 'flex', flexDirection: 'column', gap: '8px', flexShrink: 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
                      <span
                        style={{
                          fontSize: '14px',
                          fontWeight: 600,
                          color: 'var(--color-text)',
                        }}
                      >
                        章节目录
                      </span>
                      <span
                        style={{
                          fontSize: '11.5px',
                          fontWeight: 600,
                          fontVariantNumeric: 'tabular-nums',
                          color:
                            completedChaptersCount === chapters.length
                              ? 'var(--color-success)'
                              : 'var(--color-primary)',
                        }}
                      >
                        {completedChaptersCount}/{chapters.length} 章 · {totalGeneratedWords.toLocaleString()} 字
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        isMobile ? setMobileChapterDrawerOpen(false) : setChapterSidebarCollapsed(true)
                      }
                      title={isMobile ? '关闭章节目录抽屉' : '收起左侧目录栏，正文区域全宽展开'}
                      aria-label={isMobile ? '关闭章节目录' : '收起章节目录'}
                      className="bm-btn bm-btn-ghost bm-btn-sm"
                      style={{
                        height: isMobile ? '30px' : '24px',
                        padding: isMobile ? '0 8px' : '0 6px',
                        fontSize: '11.5px',
                        flexShrink: 0,
                      }}
                    >
                      {isMobile ? (
                        <>
                          <X size={14} />
                          <span>关闭</span>
                        </>
                      ) : (
                        '收起'
                      )}
                    </button>
                  </div>
                  <div
                    style={{
                      height: '5px',
                      background: 'var(--color-surface-muted)',
                      borderRadius: '999px',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${
                          chapters.length > 0
                            ? Math.round((completedChaptersCount / chapters.length) * 100)
                            : 0
                        }%`,
                        height: '100%',
                        background:
                          completedChaptersCount === chapters.length
                            ? 'var(--color-success)'
                            : 'var(--color-primary)',
                        borderRadius: '999px',
                        transition: 'width 0.3s ease',
                      }}
                    />
                  </div>

                  {batchRunning ? (
                    <button
                      type="button"
                      onClick={() => void handleStopBatch()}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                      style={{ width: '100%' }}
                    >
                      <Square size={12} /> 停止批量生成
                      {batchProgress ? ` (${batchProgress.completed}/${batchProgress.total})` : ''}
                    </button>
                  ) : (
                    <Tooltip
                      display="block"
                      title="一键生成未完成章节"
                      content="按当前写作设置自动生成所有尚未完成的章节，不会覆盖已有正文。"
                    >
                      <button
                        type="button"
                        onClick={() => void handleBatchGenerate(false)}
                        disabled={hasActiveChapterTasks || pendingChaptersCount === 0}
                        className={`bm-btn bm-btn-sm ${
                          pendingChaptersCount > 0 && !hasActiveChapterTasks
                            ? 'bm-btn-soft'
                            : 'bm-btn-secondary'
                        }`}
                        style={{ width: '100%' }}
                      >
                        <Play size={12} />
                        {hasActiveChapterTasks
                          ? '单章生成中...'
                          : pendingChaptersCount === 0
                            ? '全部章节已生成'
                            : `一键生成未完成章节 (${pendingChaptersCount})`}
                      </button>
                    </Tooltip>
                  )}
                </div>

                {/* 默认折叠的写作与配图设置条（收起后左侧目录区更清爽） */}
                <div
                  style={{
                    background: 'var(--color-surface-subtle)',
                    borderTop: '1px solid var(--color-border)',
                    borderBottom: '1px solid var(--color-border)',
                    flexShrink: 0,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setShowBatchSettings((prev) => !prev)}
                    aria-expanded={showBatchSettings}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      padding: '8px 14px',
                      border: 'none',
                      background: 'transparent',
                      cursor: 'pointer',
                      fontSize: '12px',
                      color: 'var(--color-text-secondary)',
                      textAlign: 'left',
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <SlidersHorizontal size={12} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {GEN_MODE_SHORT_LABELS[genMode] || '知识库+大纲'} · 自动配图{enableIllustration ? '开' : '关'}
                      </span>
                    </span>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '2px',
                        color: 'var(--color-primary)',
                        fontWeight: 500,
                        flexShrink: 0,
                      }}
                    >
                      {showBatchSettings ? '收起' : '写作设置'}
                      {showBatchSettings ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    </span>
                  </button>

                  {showBatchSettings && (
                    <div
                      style={{
                        padding: '0 14px 12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                      }}
                    >
                      <div>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            marginBottom: '4px',
                          }}
                        >
                          <label
                            htmlFor="bm-gen-mode-select"
                            style={{
                              fontSize: '11.5px',
                              fontWeight: 500,
                              color: 'var(--color-text-secondary)',
                            }}
                          >
                            章节编写方式
                          </label>
                          <InfoTip
                            title="章节编写方式"
                            content="结合知识库+大纲：引用企业素材并按大纲撰写；严格仅用知识库：仅整理原文不发挥；按大纲编写：无知识库时按行业方案生成；自由扩充：拓展亮点方案。"
                          />
                        </div>
                        <select
                          id="bm-gen-mode-select"
                          value={genMode}
                          onChange={(e) => setGenMode(e.target.value)}
                          disabled={isCurrentChapterStreaming || batchRunning}
                          className="bm-select bm-select-sm"
                        >
                          <option value="A">结合企业知识库 + 大纲编写（推荐）</option>
                          <option value="B">严格仅用企业知识库（客观资质专用）</option>
                          <option value="C">按招标要求与大纲编写（无需知识库）</option>
                          <option value="D">自由发散扩充构思（亮点方案适用）</option>
                        </select>
                      </div>

                      <div
                        style={{
                          padding: '8px 10px',
                          borderRadius: '7px',
                          background: 'var(--color-surface)',
                          border: `1px solid ${
                            enableIllustration && !aiImageStatus.effectiveConfigured
                              ? 'var(--color-warning)'
                              : 'var(--color-border)'
                          }`,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '5px',
                        }}
                      >
                        <label
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '7px',
                            cursor: isCurrentChapterStreaming || batchRunning ? 'not-allowed' : 'pointer',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: 'var(--color-text)',
                            lineHeight: 1.4,
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={enableIllustration}
                            onChange={(e) => setEnableIllustration(e.target.checked)}
                            disabled={isCurrentChapterStreaming || batchRunning}
                            style={{
                              width: '14px',
                              height: '14px',
                              marginTop: '2px',
                              flexShrink: 0,
                              cursor: isCurrentChapterStreaming || batchRunning ? 'not-allowed' : 'pointer',
                            }}
                          />
                          <span>生成正文时自动配图（每章 1 张）</span>
                        </label>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '6px',
                            flexWrap: 'wrap',
                            paddingLeft: '21px',
                            fontSize: '11px',
                          }}
                        >
                          <span
                            style={{
                              color: aiImageProvidersLoading
                                ? 'var(--color-text-muted)'
                                : aiImageStatus.effectiveConfigured
                                  ? 'var(--color-success)'
                                  : 'var(--color-warning-hover)',
                              lineHeight: 1.4,
                            }}
                          >
                            {aiImageProvidersLoading
                              ? '读取配图模型...'
                              : aiImageStatus.effectiveConfigured
                                ? `已就绪：${
                                    aiImageStatus.selectedProviderInfo
                                      ? aiImageStatus.selectedProviderInfo.display_name ||
                                        aiImageStatus.selectedProviderInfo.name
                                      : aiImageStatus.activeSummary
                                  }`
                                : '未配置配图模型'}
                          </span>
                          {!aiImageProvidersLoading && !aiImageStatus.effectiveConfigured ? (
                            <button
                              type="button"
                              onClick={() => navigate('/settings?tab=llm')}
                              style={{
                                border: 'none',
                                background: 'transparent',
                                padding: 0,
                                color: 'var(--color-primary)',
                                fontSize: '11px',
                                fontWeight: 600,
                                cursor: 'pointer',
                                textDecoration: 'underline',
                              }}
                            >
                              前往模型配置
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setActiveToolDrawer('illustration');
                                if (isMobile) setMobileChapterDrawerOpen(false);
                              }}
                              style={{
                                border: 'none',
                                background: 'transparent',
                                padding: 0,
                                color: 'var(--color-primary)',
                                fontSize: '11px',
                                cursor: 'pointer',
                              }}
                            >
                              调整配图参数
                            </button>
                          )}
                        </div>
                      </div>

                      {!batchRunning && completedChaptersCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            if (isMobile) setMobileChapterDrawerOpen(false);
                            setPendingConfirmAction({ type: 'batch_force_regenerate' });
                            setOverwriteMsg(
                              `确定要重新生成全部 ${chapters.length} 个章节吗？\n\n系统会在重写每一章前自动将原有正文备份至「历史版本」（可随时一键回退）${
                                enableIllustration ? '，并同步重新生成各章配图' : ''
                              }。\n生成期间每完成一章即可立即点击查看，切换其他页面后台也会继续运行。`,
                            );
                            setShowOverwriteConfirm(true);
                          }}
                          disabled={hasActiveChapterTasks || chapters.length === 0}
                          className="bm-btn bm-btn-ghost bm-btn-sm"
                          style={{
                            width: '100%',
                            border: '1px dashed var(--color-border-strong)',
                            fontSize: '12px',
                          }}
                        >
                          <RefreshCw size={12} /> 重新生成全部章节 ({chapters.length})
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* 独立滚动章节目录列表（生成期间始终允许自由切换查看任意章节） */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    padding: '8px',
                    ...(isMobile
                      ? {
                          flex: 1,
                          minHeight: 0,
                          overflowY: 'auto',
                          WebkitOverflowScrolling: 'touch',
                        }
                      : {
                          maxHeight: 'calc(100vh - 240px)',
                          minHeight: '280px',
                          overflowY: 'auto',
                        }),
                  }}
                >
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
                    const chGeneratingLabel = isChBatchContent
                      ? batchActiveInfo!.chars > 0
                        ? `编写中 ${batchActiveInfo!.chars.toLocaleString()}字`
                        : '编写中...'
                      : '生成中...';
                    const showSupplementTag =
                      Boolean(ch.has_supplement) || (isActive && Boolean(chapterSupplement.trim()));
                    const showIllustrationTag =
                      Boolean((ch as ChapterInfo & { has_illustration?: boolean }).has_illustration) ||
                      (isActive && (chapterHasIllustration || Boolean(chapterIllustrationUrl)));
                    const dotColor = isChGenerating
                      ? 'var(--color-primary)'
                      : isGenerated
                        ? 'var(--color-success)'
                        : isPartial
                          ? 'var(--color-warning)'
                          : 'var(--color-border-strong)';

                    return (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => requestChapterChange(ch.id)}
                        title={
                          isChGenerating
                            ? `${ch.title}（${chGeneratingLabel}，点击可查看进度）`
                            : isChIllustrating
                              ? `${ch.title}（正文已可读，后台正在生成 AI 配图）`
                              : ch.title
                        }
                        className={`bm-chapter-item${isActive ? ' is-active' : ''}`}
                        style={{
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                          {isChGenerating ? (
                            <Loader2
                              size={12}
                              className="animate-spin"
                              color="var(--color-primary)"
                              style={{ marginTop: '4px', flexShrink: 0 }}
                            />
                          ) : (
                            <span
                              aria-hidden="true"
                              style={{
                                width: '7px',
                                height: '7px',
                                borderRadius: '50%',
                                background: dotColor,
                                marginTop: '6px',
                                flexShrink: 0,
                              }}
                            />
                          )}
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: '13px',
                                fontWeight: isActive ? 600 : 500,
                                color: isActive ? 'var(--color-primary-hover)' : 'var(--color-text)',
                                lineHeight: 1.4,
                                wordBreak: 'break-word',
                              }}
                            >
                              <span
                                style={{
                                  color: isActive ? 'var(--color-primary)' : 'var(--color-text-muted)',
                                  marginRight: '4px',
                                  fontVariantNumeric: 'tabular-nums',
                                }}
                              >
                                {idx + 1}.
                              </span>
                              {ch.title}
                            </div>

                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '6px',
                                marginTop: '4px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <span
                                style={{
                                  fontSize: '11.5px',
                                  fontVariantNumeric: 'tabular-nums',
                                  color: isChGenerating
                                    ? 'var(--color-primary)'
                                    : isGenerated
                                      ? 'var(--color-success)'
                                      : isPartial
                                        ? 'var(--color-warning-hover)'
                                        : 'var(--color-text-muted)',
                                  fontWeight: isChGenerating || isGenerated || isPartial ? 500 : 400,
                                }}
                              >
                                {isChGenerating
                                  ? chGeneratingLabel
                                  : isGenerated
                                    ? `已生成 · ${(ch.word_count || 0).toLocaleString()} 字`
                                    : isPartial
                                      ? `草稿（半途保存）· ${(ch.word_count || 0).toLocaleString()} 字`
                                      : '待生成'}
                              </span>
                              {(isChIllustrating || showSupplementTag || showIllustrationTag || (ch.revision_count || 0) > 0) && (
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', flexShrink: 0 }}>
                                  {isChIllustrating && (
                                    <span
                                      title="后台正在为本章生成 AI 配图，正文可正常阅读与编辑"
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '2px',
                                        fontSize: '10.5px',
                                        color: 'var(--color-primary)',
                                        background: 'var(--color-primary-light)',
                                        border: '1px solid var(--color-primary-border)',
                                        padding: '0 5px',
                                        borderRadius: '999px',
                                        fontWeight: 500,
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      <Loader2 size={9} className="animate-spin" />
                                      {chManualImageTask ? `${chManualImageTask.progress}%` : '配图'}
                                    </span>
                                  )}
                                  {showIllustrationTag && !isChIllustrating && (
                                    <span
                                      title="本章已绑定 AI 配图，导出 Word / PDF 时自动嵌入"
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '2px',
                                        fontSize: '10.5px',
                                        color: '#0369a1',
                                        background: '#e0f2fe',
                                        padding: '0 5px',
                                        borderRadius: '999px',
                                        fontWeight: 500,
                                      }}
                                    >
                                      <ImageIcon size={9} /> 图
                                    </span>
                                  )}
                                  {showSupplementTag && (
                                    <span
                                      title="本章已填写补充素材"
                                      style={{
                                        fontSize: '10.5px',
                                        color: 'var(--color-primary)',
                                        background: 'var(--color-primary-light)',
                                        padding: '0 5px',
                                        borderRadius: '999px',
                                        fontWeight: 500,
                                      }}
                                    >
                                      素材
                                    </span>
                                  )}
                                  {(ch.revision_count || 0) > 0 && (
                                    <span
                                      title={`本章已记录 ${ch.revision_count} 条多轮修改建议约束`}
                                      style={{
                                        fontSize: '10.5px',
                                        color: '#7c3aed',
                                        background: '#f5f3ff',
                                        padding: '0 5px',
                                        borderRadius: '999px',
                                        fontWeight: 500,
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      精修{ch.revision_count}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
              )}

              {/* 右侧栏 (1fr)：专注型章节创作与精修工作台 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
                {/* 后台受控并发批量生成进度卡片（不锁目录，完成一章可立即点击查看） */}
                {batchRunning && batchProgress && (
                  <div
                    className="bm-callout bm-callout-info"
                    style={{
                      flexDirection: 'column',
                      alignItems: 'stretch',
                      gap: '8px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '8px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
                        <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                        <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                          正在批量生成正文 · 已完成 <strong>{batchProgress.completed} / {batchProgress.total}</strong> 章
                          {batchActiveChapters.length === 0 && batchProgress.title ? (
                            <>
                              {' '}· 正在撰写《<strong>{batchProgress.title}</strong>》
                            </>
                          ) : null}
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                        <span style={{ fontSize: '12px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                          {batchProgress.progress}%
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleStopBatch()}
                          className="bm-btn bm-btn-danger bm-btn-sm"
                          style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                        >
                          <Square size={10} /> 停止批量生成
                        </button>
                      </div>
                    </div>
                    <div
                      style={{
                        height: '5px',
                        background: 'rgba(37, 99, 235, 0.14)',
                        borderRadius: '999px',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${Math.min(100, Math.max(4, batchProgress.progress))}%`,
                          height: '100%',
                          background: 'var(--color-primary)',
                          borderRadius: '999px',
                          transition: 'width 0.3s ease',
                        }}
                      />
                    </div>
                    {batchActiveChapters.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {batchActiveChapters.map((item) => (
                          <button
                            key={item.chapter_id}
                            type="button"
                            onClick={() => requestChapterChange(item.chapter_id)}
                            title={`点击查看《${item.title}》实时生成进度`}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '5px',
                              padding: '3px 9px',
                              borderRadius: '999px',
                              fontSize: '11.5px',
                              fontWeight: 500,
                              cursor: 'pointer',
                              border:
                                selectedChapterId === item.chapter_id
                                  ? '1px solid var(--color-primary)'
                                  : '1px solid rgba(37, 99, 235, 0.25)',
                              background:
                                selectedChapterId === item.chapter_id
                                  ? 'rgba(37, 99, 235, 0.14)'
                                  : 'var(--color-surface)',
                              color: 'var(--color-primary-hover)',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            <Loader2 size={11} className="animate-spin" />
                            <span
                              style={{
                                maxWidth: '140px',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {item.title}
                            </span>
                            <span style={{ opacity: 0.8 }}>
                              {item.phase === 'illustration'
                                ? '配图中'
                                : item.chars > 0
                                  ? `${item.chars.toLocaleString()}字`
                                  : '准备中'}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 一体化章节文档精修卡片 */}
                <div className="bm-card" style={{ overflow: 'hidden' }}>
                  {/* 1. 顶部清爽章节标题栏：仅放核心主操作（AI 撰写本章 + 保存修改） */}
                  <div
                    style={{
                      padding: isMobile ? '12px 14px' : '16px 20px',
                      borderBottom: '1px solid var(--color-border)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: isMobile ? '10px' : '12px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ minWidth: 0, flex: isMobile ? '1 1 100%' : '1 1 280px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        {(isMobile || chapterSidebarCollapsed) && (
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '8px',
                              flexWrap: 'wrap',
                              width: isMobile ? '100%' : 'auto',
                            }}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                isMobile
                                  ? setMobileChapterDrawerOpen(true)
                                  : setChapterSidebarCollapsed(false)
                              }
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                              style={{
                                height: isMobile ? '34px' : '28px',
                                padding: isMobile ? '0 10px' : '0 9px',
                                fontSize: '12px',
                                flexShrink: 0,
                              }}
                            >
                              <ListTree size={13} />
                              <span>展开目录 ({completedChaptersCount}/{chapters.length})</span>
                            </button>
                            <select
                              aria-label="快速切换章节"
                              value={selectedChapterId}
                              onChange={(e) => requestChapterChange(e.target.value)}
                              className="bm-select bm-select-sm"
                              style={
                                isMobile
                                  ? {
                                      flex: '1 1 150px',
                                      minWidth: 0,
                                      width: '100%',
                                      maxWidth: '100%',
                                      height: '34px',
                                    }
                                  : { width: 'auto', maxWidth: '240px', height: '28px' }
                              }
                            >
                              {chapters.map((ch, idx) => (
                                <option key={ch.id} value={ch.id}>
                                  {idx + 1}. {ch.title} {isChapterCompleted(ch.status) ? '✓' : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                        <h3
                          style={{
                            fontSize: '16px',
                            fontWeight: 700,
                            margin: 0,
                            color: 'var(--color-text)',
                            lineHeight: 1.35,
                          }}
                        >
                          {selectedChapter ? selectedChapter.title : '请选择章节'}
                        </h3>
                        {selectedChapter && (
                          <span
                            className={`bm-badge ${
                              isChapterCompleted(selectedChapter.status)
                                ? 'bm-badge-success'
                                : selectedChapter.status === 'partial'
                                ? 'bm-badge-warning'
                                : 'bm-badge-neutral'
                            }`}
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                          >
                            {isChapterCompleted(selectedChapter.status)
                              ? `已生成 · ${(selectedChapter.word_count || 0).toLocaleString()} 字`
                              : selectedChapter.status === 'partial'
                              ? `草稿（半途保存）· ${(selectedChapter.word_count || 0).toLocaleString()} 字`
                              : '待生成'}
                          </span>
                        )}
                        {chapterHasIllustration && (
                          <span className="bm-badge bm-badge-primary">
                            <ImageIcon size={11} /> 已绑定配图
                          </span>
                        )}
                        {!isSelectedChapterStreaming && (() => {
                          const pendingCount = (streamContent.match(/【待补[^】]*】/g) || []).length;
                          if (pendingCount === 0) return null;
                          return (
                            <button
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
                              className="bm-badge bm-badge-warning"
                              style={{ cursor: 'pointer', border: 'none', fontVariantNumeric: 'tabular-nums' }}
                              title="本章含未填写的【待补】占位项，点击切换至编辑并直接定位"
                            >
                              <AlertTriangle size={11} /> 待补 {pendingCount} 处（点击定位）
                            </button>
                          );
                        })()}
                        {contentDirty && !isCurrentChapterStreaming && (
                          <span className="bm-badge bm-badge-warning">有未保存修改</span>
                        )}
                        {isSelectedChapterStreaming && (
                          <span
                            className="bm-badge bm-badge-primary"
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                          >
                            <Loader2 size={11} className="animate-spin" />
                            流式生成中（{streamContent.length.toLocaleString()} 字）
                          </span>
                        )}
                        {!isSelectedChapterStreaming && isSelectedChapterBatchGenerating && (
                          <span
                            className="bm-badge bm-badge-primary"
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                          >
                            <Loader2 size={11} className="animate-spin" />
                            {(selectedBatchActiveChapter?.chars || 0) > 0
                              ? `后台撰写中（${selectedBatchActiveChapter!.chars.toLocaleString()} 字）`
                              : '后台撰写中...'}
                          </span>
                        )}
                        {!isSelectedChapterStreaming &&
                          !isSelectedChapterBatchGenerating &&
                          isSelectedChapterBatchIllustrating && (
                            <span className="bm-badge bm-badge-primary">
                              <Loader2 size={11} className="animate-spin" />
                              后台配图生成中...
                            </span>
                          )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
                      {!isCurrentChapterStreaming && (streamContent || manualEditMode || contentDirty) && (
                        <button
                          type="button"
                          onClick={() => void handleSaveChapterContent()}
                          disabled={chapterSaving || !selectedChapterId}
                          className={`bm-btn bm-btn-sm ${
                            contentDirty ? 'bm-btn-soft' : 'bm-btn-secondary'
                          }`}
                        >
                          {chapterSaving ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Save size={13} />
                          )}
                          {chapterSaving ? '保存中...' : contentDirty ? '保存正文修改' : '保存修改'}
                        </button>
                      )}

                      {isSelectedChapterStreaming ? (
                        <button
                          type="button"
                          onClick={() => void handleStopChapterStream(selectedChapterId)}
                          className="bm-btn bm-btn-danger bm-btn-sm"
                        >
                          <Square size={12} /> 停止生成
                        </button>
                      ) : isSelectedChapterBatchGenerating ? (
                        <button
                          type="button"
                          onClick={() => void handleStopBatch()}
                          className="bm-btn bm-btn-danger bm-btn-sm"
                        >
                          <Square size={12} /> 停止批量生成
                        </button>
                      ) : (
                        <Tooltip
                          title={streamContent.trim() ? '重新生成本章' : 'AI 撰写本章'}
                          content="结合招标要点与补充素材生成本章正文，重生成前自动备份旧稿。"
                        >
                          <button
                            type="button"
                            disabled={batchRunning || !selectedChapterId}
                            onClick={() =>
                              void handleStreamGenerate(selectedChapterId, {
                                useExistingContent: false,
                              })
                            }
                            className="bm-btn bm-btn-primary bm-btn-sm"
                          >
                            <Sparkles size={13} />
                            {streamContent.trim() ? '重新生成本章' : 'AI 撰写本章'}
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>

                  {/* 2. 二级任务工具条：渐进式披露辅助能力 + 右侧预览/编辑视图切换 */}
                  <div
                    style={{
                      padding: isMobile ? '0 12px' : '0 20px',
                      background: 'var(--color-surface-subtle)',
                      borderBottom: '1px solid var(--color-border)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: isMobile ? '4px' : '12px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div
                      className="bm-tabs-underline bm-scroll-tabs"
                      style={{ borderBottom: 'none', maxWidth: '100%' }}
                    >
                      <Tooltip
                        title="本章得分点"
                        content="查看本章关联的招标评分细则与 ★/▲ 实质性要求。"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) => (prev === 'hints' ? 'none' : 'hints'))
                          }
                          className={`bm-tab-underline ${
                            activeToolDrawer === 'hints' ? 'is-active' : ''
                          }`}
                          style={{ padding: '10px 9px' }}
                        >
                          <Info size={13} />
                          <span>本章得分点</span>
                          {hasChapterHints && (
                            <span
                              className="bm-tab-count"
                              style={
                                mandatoryHintsCount > 0 && activeToolDrawer !== 'hints'
                                  ? {
                                      background: 'var(--color-warning-light)',
                                      color: 'var(--color-warning-hover)',
                                    }
                                  : undefined
                              }
                            >
                              {scoringHintsCount + mandatoryHintsCount}
                            </span>
                          )}
                        </button>
                      </Tooltip>

                      <Tooltip
                        title="补充素材"
                        content="录入产品型号、团队、承诺等自有素材，AI 撰写时优先采用。"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) =>
                              prev === 'supplement' ? 'none' : 'supplement',
                            )
                          }
                          className={`bm-tab-underline ${
                            activeToolDrawer === 'supplement' ? 'is-active' : ''
                          }`}
                          style={{ padding: '10px 9px' }}
                        >
                          <FileText size={13} />
                          <span>补充素材</span>
                          {supplementDirty ? (
                            <span
                              className="bm-tab-count"
                              style={{
                                background: 'var(--color-warning-light)',
                                color: 'var(--color-warning-hover)',
                              }}
                            >
                              未保存
                            </span>
                          ) : chapterSupplement.trim() ? (
                            <span className="bm-tab-count">已填</span>
                          ) : null}
                        </button>
                      </Tooltip>

                      <Tooltip
                        title="按意见重写"
                        content="输入修改意见，AI 基于当前正文定向改写。"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) =>
                              prev === 'revision' ? 'none' : 'revision',
                            )
                          }
                          className={`bm-tab-underline ${
                            activeToolDrawer === 'revision' ? 'is-active' : ''
                          }`}
                          style={{ padding: '10px 9px' }}
                        >
                          <RefreshCw size={13} />
                          <span>按意见重写</span>
                          {revisionHistory.length > 0 && (
                            <span
                              className="bm-tab-count"
                              style={
                                activeToolDrawer !== 'revision'
                                  ? {
                                      background: '#f5f3ff',
                                      color: '#7c3aed',
                                    }
                                  : undefined
                              }
                            >
                              {revisionHistory.length}
                            </span>
                          )}
                          {revisionInstruction.trim() && (
                            <span
                              aria-hidden="true"
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '50%',
                                background: 'var(--color-primary)',
                              }}
                            />
                          )}
                        </button>
                      </Tooltip>

                      <Tooltip
                        title="扩写/润色"
                        content="一键扩写、专业润色、精简去水或量化指标，确认后再替换正文。"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) =>
                              prev === 'expand' ? 'none' : 'expand',
                            )
                          }
                          className={`bm-tab-underline ${
                            activeToolDrawer === 'expand' ? 'is-active' : ''
                          }`}
                          style={{ padding: '10px 9px' }}
                        >
                          <Wand2 size={13} />
                          <span>扩写/润色</span>
                          {expandPreview && (
                            <span
                              className="bm-tab-count"
                              style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}
                            >
                              待确认
                            </span>
                          )}
                        </button>
                      </Tooltip>

                      <Tooltip
                        title="章节配图"
                        content="生成或更换本章示意图，直接显示在正文插图位置并随 Word/PDF 自动导出。"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setActiveToolDrawer((prev) =>
                              prev === 'illustration' ? 'none' : 'illustration',
                            )
                          }
                          className={`bm-tab-underline ${
                            activeToolDrawer === 'illustration' ? 'is-active' : ''
                          }`}
                          style={{ padding: '10px 9px' }}
                        >
                          <ImageIcon size={13} />
                          <span>章节配图</span>
                          {chapterHasIllustration && (
                            <span
                              className="bm-tab-count"
                              style={{
                                background: 'var(--color-success-light)',
                                color: 'var(--color-success)',
                              }}
                            >
                              已配
                            </span>
                          )}
                        </button>
                      </Tooltip>

                      {chapterVersions.length > 0 && !isCurrentChapterStreaming && (
                        <Tooltip
                          title="历史版本"
                          content="保留最近 5 版旧稿快照，支持查看全文与一键回退。"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setActiveToolDrawer((prev) =>
                                prev === 'versions' ? 'none' : 'versions',
                              )
                            }
                            className={`bm-tab-underline ${
                              activeToolDrawer === 'versions' ? 'is-active' : ''
                            }`}
                            style={{ padding: '10px 9px' }}
                          >
                            <History size={13} />
                            <span>历史版本</span>
                            <span className="bm-tab-count">{chapterVersions.length}</span>
                          </button>
                        </Tooltip>
                      )}
                    </div>

                    {!isCurrentChapterStreaming && (streamContent || manualEditMode || contentDirty) && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: isMobile ? 'space-between' : 'flex-start',
                          width: isMobile ? '100%' : 'auto',
                          borderTop: isMobile ? '1px solid var(--color-border)' : undefined,
                          gap: '8px',
                          padding: '6px 0',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div className="bm-segmented" style={{ padding: '2px' }}>
                          <button
                            type="button"
                            onClick={() => setManualEditMode(false)}
                            className={`bm-segmented-item ${!manualEditMode ? 'is-active' : ''}`}
                            style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                          >
                            <Eye size={12} /> 预览
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setManualEditMode(true);
                              setTimeout(() => manualEditorRef.current?.focus(), 0);
                            }}
                            className={`bm-segmented-item ${manualEditMode ? 'is-active' : ''}`}
                            style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                          >
                            <Edit3 size={12} /> 编辑
                          </button>
                        </div>

                        {streamContent && (
                          <button
                            type="button"
                            onClick={() => void handleCopyContent()}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                            style={{
                              height: '28px',
                              color: contentCopied ? 'var(--color-success)' : undefined,
                            }}
                          >
                            {contentCopied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {contentCopied ? '已复制' : '复制'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 3. 按需展开的可折叠抽屉区（同一时刻最多展开一个，杜绝表单堆叠压迫感） */}
                  {activeToolDrawer === 'hints' && (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px' : '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                          marginBottom: '12px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                            本章关联得分点与 ★/▲ 实质性要求
                          </span>
                          <span className="bm-section-meta">已自动注入 AI</span>
                          {scoringHintsCount > 0 && (
                            <span className="bm-badge bm-badge-warning">得分点 {scoringHintsCount}</span>
                          )}
                          {mandatoryHintsCount > 0 && (
                            <span className="bm-badge bm-badge-danger">★/▲ 参数 {mandatoryHintsCount}</span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => navigate('/interpret')}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                          >
                            查看全部实质性要求 <ArrowRight size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setActiveToolDrawer('none')}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            title="收起面板"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>

                      {hasChapterHints ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                          {scoringHintsCount > 0 && (
                            <div>
                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  color: 'var(--color-text-secondary)',
                                  marginBottom: '6px',
                                }}
                              >
                                关联评分得分点（{scoringHintsCount} 项）
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                {chapterHints?.scoring_points?.map((sp, idx) => (
                                  <div
                                    key={`${sp.item}-${idx}`}
                                    style={{
                                      padding: '10px 12px',
                                      background: 'var(--color-surface)',
                                      borderRadius: '8px',
                                      border: '1px solid var(--color-border)',
                                      fontSize: '12.5px',
                                      lineHeight: 1.55,
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      {sp.category && (
                                        <span className="bm-badge bm-badge-neutral">{sp.category}</span>
                                      )}
                                      <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                                        {sp.item}
                                      </span>
                                      {sp.score !== undefined && (
                                        <span
                                          className="bm-badge bm-badge-primary"
                                          style={{ fontVariantNumeric: 'tabular-nums' }}
                                        >
                                          {sp.score}分
                                        </span>
                                      )}
                                      {sp.clause_no && (
                                        <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                          {sp.clause_no}
                                        </span>
                                      )}
                                    </div>
                                    {sp.full_score_criteria && (
                                      <div style={{ color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                                        满分标准：{sp.full_score_criteria}
                                      </div>
                                    )}
                                    {sp.evidence_or_focus && (
                                      <div
                                        style={{
                                          color: 'var(--color-success)',
                                          fontSize: '12px',
                                          marginTop: '3px',
                                        }}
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
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  color: 'var(--color-danger)',
                                  marginBottom: '6px',
                                }}
                              >
                                关联 ★/▲ 实质性技术参数（{mandatoryHintsCount} 项）
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                {chapterHints?.mandatory_params?.map((mp, idx) => {
                                  const isStar = mp.marker === '★' || mp.requirement.startsWith('★');
                                  return (
                                    <div
                                      key={`mp-${idx}`}
                                      style={{
                                        padding: '10px 12px',
                                        background: 'var(--color-surface)',
                                        borderRadius: '8px',
                                        border: '1px solid var(--color-border)',
                                        borderLeft: `3px solid ${
                                          isStar ? 'var(--color-danger)' : 'var(--color-warning)'
                                        }`,
                                        fontSize: '12.5px',
                                        lineHeight: 1.55,
                                      }}
                                    >
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                        <span
                                          className={`bm-badge ${
                                            isStar ? 'bm-badge-danger' : 'bm-badge-warning'
                                          }`}
                                        >
                                          {mp.marker || (isStar ? '★' : '▲')}
                                        </span>
                                        {mp.module && (
                                          <span
                                            style={{
                                              fontSize: '12px',
                                              color: 'var(--color-primary)',
                                              fontWeight: 500,
                                            }}
                                          >
                                            [{mp.module}]
                                          </span>
                                        )}
                                        {mp.clause_no && (
                                          <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                            {mp.clause_no}
                                          </span>
                                        )}
                                      </div>
                                      <div style={{ color: 'var(--color-text)', marginTop: '4px' }}>
                                        {mp.requirement}
                                      </div>
                                      {mp.evidence_required && (
                                        <div
                                          style={{
                                            fontSize: '12px',
                                            color: 'var(--color-warning-hover)',
                                            marginTop: '3px',
                                          }}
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
                        <div className="bm-callout bm-callout-info" style={{ alignItems: 'center' }}>
                          <Info size={15} style={{ flexShrink: 0 }} />
                          <span>本章暂无单独映射要点，撰写时将参考项目整体招标要求。</span>
                        </div>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'supplement' && (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px' : '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <FileText size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            本章补充说明与自有素材
                          </span>
                          {supplementDirty && <span className="bm-badge bm-badge-warning">未保存</span>}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => void handleSaveSupplement()}
                            disabled={supplementSaving || isCurrentChapterStreaming || !selectedChapterId}
                            className={`bm-btn bm-btn-sm ${
                              supplementDirty ? 'bm-btn-primary' : 'bm-btn-secondary'
                            }`}
                          >
                            {supplementSaving ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Save size={12} />
                            )}
                            保存补充说明
                          </button>
                          <button
                            type="button"
                            onClick={() => setActiveToolDrawer('none')}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            title="收起面板"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>
                      <textarea
                        rows={3}
                        value={chapterSupplement}
                        disabled={isCurrentChapterStreaming}
                        onChange={(e) => {
                          setChapterSupplement(e.target.value);
                          setSupplementDirty(true);
                        }}
                        placeholder="输入产品型号、团队配置、承诺指标等自有素材（AI 生成时自动融合）..."
                        className="bm-textarea"
                      />
                    </div>
                  )}

                  {activeToolDrawer === 'revision' && (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px' : '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Sparkles size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            按修改建议重新生成
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          {revisionInstruction.trim() && (
                            <button
                              type="button"
                              onClick={() => setRevisionInstruction('')}
                              disabled={isCurrentChapterStreaming}
                              className="bm-btn bm-btn-ghost bm-btn-sm"
                            >
                              清空
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={
                              isCurrentChapterStreaming ||
                              batchRunning ||
                              !selectedChapterId ||
                              !revisionInstruction.trim()
                            }
                            onClick={() =>
                              void handleStreamGenerate(selectedChapterId, {
                                revisionInstruction: revisionInstruction.trim(),
                                useExistingContent: Boolean(streamContent.trim()),
                              })
                            }
                            title={
                              revisionInstruction.trim()
                                ? streamContent.trim()
                                  ? '基于当前已有正文，按您的修改建议重写完整章节'
                                  : '按您的写作建议生成本章正文'
                                : '请先输入或点选下方快捷修改建议'
                            }
                            className="bm-btn bm-btn-primary bm-btn-sm"
                          >
                            <RefreshCw size={12} />
                            按建议重新生成
                          </button>
                          <button
                            type="button"
                            onClick={() => setActiveToolDrawer('none')}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            title="收起面板"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>

                      {/* 多轮建议上下文记忆区（默认折叠为单行摘要，避免压低输入框） */}
                      {revisionHistory.length > 0 ? (
                        <details
                          style={{
                            padding: '8px 12px',
                            background: 'var(--color-surface)',
                            border: '1px solid var(--color-border)',
                            borderRadius: '8px',
                          }}
                        >
                          <summary
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '10px',
                              flexWrap: 'wrap',
                              cursor: 'pointer',
                              userSelect: 'none',
                              listStyle: 'none',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <History size={13} color="#7c3aed" />
                              <span
                                style={{
                                  fontSize: '12.5px',
                                  fontWeight: 600,
                                  color: 'var(--color-text)',
                                }}
                              >
                                多轮建议上下文记忆（共 {revisionHistory.length} 条 ·{' '}
                                {applyRevisionHistory ? '重写时自动携带' : '已暂停携带'}）
                              </span>
                            </div>
                            <span style={{ fontSize: '11.5px', color: 'var(--color-primary)', fontWeight: 500 }}>
                              展开查看 / 管理
                            </span>
                          </summary>

                          <div
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '8px',
                              marginTop: '10px',
                              paddingTop: '8px',
                              borderTop: '1px solid var(--color-border)',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                              <label
                                title="勾选后，AI 在落实本轮新建议时将持续遵守下方所有历史修改约束（仅与本轮直接冲突处以最新建议为准）"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  cursor: isCurrentChapterStreaming ? 'not-allowed' : 'pointer',
                                  fontSize: '12px',
                                  color: 'var(--color-text-body)',
                                  userSelect: 'none',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={applyRevisionHistory}
                                  disabled={isCurrentChapterStreaming}
                                  onChange={(e) => setApplyRevisionHistory(e.target.checked)}
                                  style={{ width: '14px', height: '14px', cursor: isCurrentChapterStreaming ? 'not-allowed' : 'pointer' }}
                                />
                                携带历史建议约束
                              </label>

                              <button
                                type="button"
                                disabled={isCurrentChapterStreaming || revisionBusy}
                                onClick={() => void handleClearRevisions()}
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                                style={{
                                  height: '24px',
                                  padding: '0 8px',
                                  fontSize: '11.5px',
                                  color: 'var(--color-danger)',
                                }}
                              >
                                <Trash2 size={11} />
                                清空全部
                              </button>
                            </div>

                          <div
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '5px',
                              maxHeight: '156px',
                              overflowY: 'auto',
                              opacity: applyRevisionHistory ? 1 : 0.55,
                              transition: 'opacity 0.15s ease',
                            }}
                          >
                            {revisionHistory.map((rev, idx) => (
                              <div
                                key={rev.id}
                                style={{
                                  display: 'flex',
                                  alignItems: 'flex-start',
                                  justifyContent: 'space-between',
                                  gap: '8px',
                                  padding: '6px 9px',
                                  borderRadius: '6px',
                                  background: 'var(--color-surface-subtle)',
                                  border: '1px solid var(--color-border)',
                                }}
                              >
                                <button
                                  type="button"
                                  disabled={isCurrentChapterStreaming}
                                  onClick={() => handleAppendRevisionChip(rev.instruction)}
                                  title={`${rev.instruction}${
                                    rev.created_at ? `\n记录时间：${formatSnapshotTime(rev.created_at)}` : ''
                                  }\n（点击可填入下方输入框继续补充）`}
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    textAlign: 'left',
                                    background: 'transparent',
                                    border: 'none',
                                    padding: 0,
                                    cursor: isCurrentChapterStreaming ? 'not-allowed' : 'pointer',
                                    display: 'flex',
                                    alignItems: 'flex-start',
                                    gap: '6px',
                                    fontSize: '12px',
                                    lineHeight: 1.5,
                                    color: 'var(--color-text-body)',
                                  }}
                                >
                                  <span
                                    style={{
                                      flexShrink: 0,
                                      fontSize: '11px',
                                      fontWeight: 600,
                                      color: '#7c3aed',
                                      background: '#f5f3ff',
                                      border: '1px solid #ddd6fe',
                                      borderRadius: '4px',
                                      padding: '0 5px',
                                      fontVariantNumeric: 'tabular-nums',
                                      marginTop: '1px',
                                    }}
                                  >
                                    #{idx + 1}
                                  </span>
                                  <span style={{ wordBreak: 'break-word', flex: 1 }}>
                                    {rev.instruction}
                                  </span>
                                  {rev.created_at && (
                                    <span
                                      style={{
                                        flexShrink: 0,
                                        fontSize: '11px',
                                        color: 'var(--color-text-muted)',
                                        fontVariantNumeric: 'tabular-nums',
                                        marginLeft: '4px',
                                      }}
                                    >
                                      {formatSnapshotTime(rev.created_at)}
                                    </span>
                                  )}
                                </button>

                                <button
                                  type="button"
                                  disabled={isCurrentChapterStreaming || revisionBusy}
                                  onClick={() => void handleDeleteRevision(rev.id)}
                                  title="移除此条历史约束（若已过时或与新要求冲突）"
                                  aria-label={`删除第 ${idx + 1} 条历史修改建议`}
                                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon bm-outline-delete-btn"
                                  style={{ width: '22px', height: '22px', flexShrink: 0 }}
                                >
                                  <X size={12} />
                                </button>
                              </div>
                            ))}
                          </div>
                          </div>
                        </details>
                      ) : null}

                      {/* 快捷修改建议胶囊 */}
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {QUICK_REVISION_CHIPS.map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            disabled={isCurrentChapterStreaming}
                            onClick={() => handleAppendRevisionChip(chip)}
                            className="bm-quick-chip"
                            style={{ padding: '4px 10px', fontSize: '12px', gap: '4px' }}
                          >
                            <Plus size={11} />
                            <span>{chip}</span>
                          </button>
                        ))}
                      </div>

                      <textarea
                        rows={2}
                        value={revisionInstruction}
                        disabled={isCurrentChapterStreaming}
                        onChange={(e) => setRevisionInstruction(e.target.value)}
                        placeholder="输入修改要求（如：补充双活容灾切换流程、明确售后响应时效）..."
                        className="bm-textarea"
                        style={{ minHeight: '68px' }}
                      />

                      {contentDirty && streamContent.trim() && (
                        <div
                          style={{
                            fontSize: '11.5px',
                            color: 'var(--color-warning-hover)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Info size={12} style={{ flexShrink: 0 }} />
                          <span>有未保存编辑，重写前将自动备份原稿。</span>
                        </div>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'expand' && (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px' : '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <Wand2 size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600 }}>AI 章节精修</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveToolDrawer('none')}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          title="收起"
                        >
                          <X size={14} />
                        </button>
                      </div>

                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                        {([
                          { key: 'expand' as const, label: '扩写充实', desc: '补充技术细节与实施步骤' },
                          { key: 'polish' as const, label: '专业润色', desc: '提升标书规范表达与可读性' },
                          { key: 'condense' as const, label: '精简去水', desc: '去除冗余套话，保留干货' },
                          { key: 'quantify' as const, label: '量化指标', desc: '补充 SLA/数字/标准号承诺' },
                        ]).map((m) => (
                          <button
                            key={m.key}
                            type="button"
                            disabled={expandLoading || !streamContent.trim()}
                            onClick={() => void handleRunChapterExpand(m.key)}
                            className={`bm-btn bm-btn-sm ${expandMode === m.key ? 'bm-btn-primary' : 'bm-btn-secondary'}`}
                            title={m.desc}
                          >
                            {expandLoading && expandMode === m.key ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Sparkles size={12} />
                            )}
                            <span>{m.label}</span>
                          </button>
                        ))}
                        <input
                          type="number"
                          min={200}
                          max={20000}
                          value={expandTargetWords}
                          onChange={(e) => setExpandTargetWords(e.target.value)}
                          placeholder="目标字数（可选）"
                          className="bm-input bm-input-sm"
                          style={{ width: isMobile ? '100%' : '138px' }}
                        />
                        <input
                          type="text"
                          value={expandInstruction}
                          onChange={(e) => setExpandInstruction(e.target.value)}
                          placeholder="附加精修要求（如：补充等保三级具体指标）"
                          className="bm-input bm-input-sm"
                          style={{ flex: isMobile ? '1 1 100%' : '1 1 220px', minWidth: 0 }}
                        />
                      </div>

                      {!streamContent.trim() && (
                        <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
                          请先生成本章正文后再使用精修功能。
                        </div>
                      )}

                      {expandProgress && (
                        <div
                          className="bm-callout bm-callout-info"
                          style={{
                            flexDirection: 'column',
                            alignItems: 'stretch',
                            gap: '8px',
                            padding: '10px 14px',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              flexWrap: 'wrap',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                              <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                              <span style={{ fontSize: '12.5px', fontWeight: 600 }}>
                                {expandTaskChapterId && expandTaskChapterId !== selectedChapterId
                                  ? '后台正在精修另一章节...'
                                  : expandProgress.message}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                              <span
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  fontVariantNumeric: 'tabular-nums',
                                }}
                              >
                                {expandProgress.progress}%
                                {expandProgress.elapsed > 0 ? ` · ${expandProgress.elapsed}s` : ''}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleCancelExpandTask()}
                                className="bm-btn bm-btn-danger bm-btn-sm"
                                style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                              >
                                <Square size={10} /> 取消精修
                              </button>
                            </div>
                          </div>
                          <div
                            style={{
                              height: '5px',
                              background: 'rgba(37, 99, 235, 0.14)',
                              borderRadius: '999px',
                              overflow: 'hidden',
                            }}
                          >
                            <div
                              style={{
                                width: `${Math.min(100, Math.max(10, expandProgress.progress))}%`,
                                height: '100%',
                                background: 'var(--color-primary)',
                                borderRadius: '999px',
                                transition: 'width 0.3s ease',
                              }}
                            />
                          </div>
                        </div>
                      )}

                      {expandPreview && (
                        <div
                          style={{
                            border: '1px solid var(--color-primary-border)',
                            borderRadius: '10px',
                            background: 'var(--color-surface)',
                            padding: '12px 14px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '10px',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px' }}>
                              <span className="bm-badge bm-badge-primary">
                                {expandSelectionRange ? '局部选区精修预览' : '精修对比预览'}
                              </span>
                              <span style={{ color: 'var(--color-text-secondary)' }}>
                                原文 {(expandPreview.original || '').length.toLocaleString()} 字 → 精修后{' '}
                                <strong>{(expandPreview.word_count || (expandPreview.revised || '').length).toLocaleString()} 字</strong>
                              </span>
                            </div>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                onClick={() => {
                                  if (selectedChapterId) {
                                    delete completedExpandByChapterRef.current[selectedChapterId];
                                  }
                                  setExpandPreview(null);
                                  setExpandSelectionRange(null);
                                }}
                                disabled={expandApplying}
                                className="bm-btn bm-btn-secondary bm-btn-sm"
                              >
                                放弃
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleApplyExpandPreview()}
                                disabled={expandApplying}
                                className="bm-btn bm-btn-primary bm-btn-sm"
                              >
                                <Check size={13} />
                                <span>
                                  {expandApplying
                                    ? '应用中...'
                                    : expandSelectionRange
                                      ? '确认替换选区并保存版本'
                                      : '确认应用并保存版本'}
                                </span>
                              </button>
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                              gap: '10px',
                            }}
                          >
                            <div>
                              <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '4px' }}>
                                原文片段
                              </div>
                              <pre
                                style={{
                                  margin: 0,
                                  padding: '10px',
                                  maxHeight: '240px',
                                  overflowY: 'auto',
                                  whiteSpace: 'pre-wrap',
                                  fontSize: '12px',
                                  lineHeight: 1.6,
                                  background: 'var(--color-surface-subtle)',
                                  borderRadius: '7px',
                                  border: '1px solid var(--color-border)',
                                }}
                              >
                                {expandPreview.original}
                              </pre>
                            </div>
                            <div>
                              <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-primary)', marginBottom: '4px' }}>
                                精修后预览（尚未覆盖正文）
                              </div>
                              <pre
                                style={{
                                  margin: 0,
                                  padding: '10px',
                                  maxHeight: '240px',
                                  overflowY: 'auto',
                                  whiteSpace: 'pre-wrap',
                                  fontSize: '12px',
                                  lineHeight: 1.6,
                                  background: '#f8fbff',
                                  borderRadius: '7px',
                                  border: '1px solid var(--color-primary-border)',
                                }}
                              >
                                {expandPreview.revised}
                              </pre>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'illustration' && (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px' : '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                      }}
                    >
                      {(() => {
                        const { activeSummary, effectiveConfigured } = aiImageStatus;
                        const drawerPreviewUrl = aiImageResult || chapterIllustrationUrl;

                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '10px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <ImageIcon size={15} color="var(--color-primary)" />
                                <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                                  章节配图设置
                                </span>
                                <span className="bm-badge bm-badge-neutral">
                                  {aiImageProvidersLoading ? '读取默认配置...' : `当前模型：${activeSummary}`}
                                </span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  onClick={() => navigate('/settings?tab=llm')}
                                  className="bm-btn bm-btn-secondary bm-btn-sm"
                                >
                                  <Settings size={12} /> 前往模型配置
                                </button>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    cursor: 'pointer',
                                    fontSize: '12.5px',
                                    fontWeight: 600,
                                    color: 'var(--color-text)',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={enableIllustration}
                                    onChange={(e) => setEnableIllustration(e.target.checked)}
                                    style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                                  />
                                  生成正文时自动配图
                                </label>
                                <button
                                  type="button"
                                  onClick={() => setActiveToolDrawer('none')}
                                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                                  title="收起面板"
                                >
                                  <X size={14} />
                                </button>
                              </div>
                            </div>

                            <div
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-secondary)',
                                background: 'var(--color-surface)',
                                border: '1px solid var(--color-border)',
                                borderRadius: '7px',
                                padding: '7px 11px',
                                lineHeight: 1.5,
                              }}
                            >
                              每章支持绑定 <strong>1 张</strong>核心示意图（架构图、流程图等）；生成后会直接嵌入正文预览的「插图位置」处（正文中未标注位置时自动附于章末），导出 Word / PDF 时保持完全一致。
                            </div>

                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : '1.3fr 1fr 1fr',
                                gap: '12px',
                              }}
                            >
                              <div>
                                <label
                                  className="bm-label"
                                  style={{ fontSize: '12px', marginBottom: '4px' }}
                                >
                                  配图供应商
                                </label>
                                <select
                                  value={aiImageProvider}
                                  onChange={(e) => setAiImageProvider(e.target.value)}
                                  className="bm-select bm-select-sm"
                                >
                                  <option value="">跟随平台默认配置（{activeSummary}）</option>
                                  {aiImageProviders.map((p) => (
                                    <option key={p.id} value={p.id}>
                                      {p.display_name || p.name}
                                      {p.configured ? '' : '（未配置 Key）'}
                                    </option>
                                  ))}
                                </select>
                                {!effectiveConfigured && (
                                  <div
                                    style={{
                                      fontSize: '11.5px',
                                      color: 'var(--color-warning-hover)',
                                      marginTop: '4px',
                                    }}
                                  >
                                    该供应商尚未配置 Key，请前往模型配置完成设置
                                  </div>
                                )}
                              </div>
                              <div>
                                <label
                                  className="bm-label"
                                  style={{ fontSize: '12px', marginBottom: '4px' }}
                                >
                                  配图尺寸
                                </label>
                                <select
                                  value={aiImageSize}
                                  onChange={(e) => setAiImageSize(e.target.value)}
                                  className="bm-select bm-select-sm"
                                >
                                  <option value="landscape_16_9">横版 16:9（推荐）</option>
                                  <option value="landscape_4_3">横版 4:3</option>
                                  <option value="portrait_4_3">竖版 4:3</option>
                                  <option value="portrait_16_9">竖版 16:9</option>
                                  <option value="square_hd">方形 高清</option>
                                  <option value="square">方形</option>
                                </select>
                              </div>
                              <div>
                                <label
                                  className="bm-label"
                                  style={{ fontSize: '12px', marginBottom: '4px' }}
                                >
                                  去水印
                                </label>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    cursor: 'pointer',
                                    fontSize: '12.5px',
                                    color: 'var(--color-text-body)',
                                    height: '30px',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={removeWatermark}
                                    onChange={(e) => setRemoveWatermark(e.target.checked)}
                                    style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                                  />
                                  自动去水印
                                </label>
                              </div>
                            </div>

                            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                              <input
                                type="text"
                                value={aiImagePrompt}
                                onChange={(e) => setAiImagePrompt(e.target.value)}
                                disabled={aiImageLoading}
                                placeholder="自定义本章配图描述词（留空则按章节标题生成）"
                                className="bm-input bm-input-sm"
                                style={{ flex: isMobile ? '1 1 100%' : 1, minWidth: 0 }}
                              />
                              <button
                                type="button"
                                onClick={() => void handleGenerateAiImage()}
                                disabled={aiImageLoading || (!aiImagePrompt.trim() && !selectedChapter?.title)}
                                className="bm-btn bm-btn-soft bm-btn-sm"
                              >
                                {aiImageLoading ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <ImageIcon size={12} />
                                )}
                                {aiImageLoading
                                  ? '生成中...'
                                  : drawerPreviewUrl
                                    ? '替换本章配图'
                                    : '生成本章配图'}
                              </button>
                            </div>

                            {aiImageProgress && (
                              <div
                                className="bm-callout bm-callout-info"
                                style={{
                                  flexDirection: 'column',
                                  alignItems: 'stretch',
                                  gap: '8px',
                                  padding: '10px 14px',
                                }}
                              >
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    gap: '8px',
                                    flexWrap: 'wrap',
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                                    <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                                    <span style={{ fontSize: '12.5px', fontWeight: 600 }}>
                                      {aiImageProgress.message}
                                    </span>
                                  </div>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                                    <span
                                      style={{
                                        fontSize: '12px',
                                        fontWeight: 600,
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      {aiImageProgress.progress}%
                                      {aiImageProgress.elapsed > 0 ? ` · ${aiImageProgress.elapsed}s` : ''}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => void handleCancelAiImageTask(selectedChapterId)}
                                      className="bm-btn bm-btn-danger bm-btn-sm"
                                      style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                                    >
                                      <Square size={10} /> 取消生图
                                    </button>
                                  </div>
                                </div>
                                <div
                                  style={{
                                    height: '5px',
                                    background: 'rgba(37, 99, 235, 0.14)',
                                    borderRadius: '999px',
                                    overflow: 'hidden',
                                  }}
                                >
                                  <div
                                    style={{
                                      width: `${Math.min(100, Math.max(8, aiImageProgress.progress))}%`,
                                      height: '100%',
                                      background: 'var(--color-primary)',
                                      borderRadius: '999px',
                                      transition: 'width 0.3s ease',
                                    }}
                                  />
                                </div>
                              </div>
                            )}

                            {drawerPreviewUrl && (
                              <div
                                style={{
                                  display: 'flex',
                                  flexDirection: isMobile ? 'column' : 'row',
                                  gap: '12px',
                                  alignItems: isMobile ? 'stretch' : 'center',
                                  padding: '10px',
                                  background: 'var(--color-surface)',
                                  borderRadius: '8px',
                                  border: '1px solid var(--color-border)',
                                }}
                              >
                                <img
                                  src={drawerPreviewUrl}
                                  alt="当前章节已绑定 AI 配图预览"
                                  style={{
                                    width: isMobile ? '100%' : '200px',
                                    height: isMobile ? 'auto' : '120px',
                                    maxHeight: isMobile ? '200px' : undefined,
                                    objectFit: 'cover',
                                    borderRadius: '6px',
                                    border: '1px solid var(--color-border)',
                                    flexShrink: 0,
                                  }}
                                />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <div
                                    style={{
                                      fontSize: '12.5px',
                                      color: 'var(--color-success)',
                                      fontWeight: 600,
                                      marginBottom: aiImageHistory.length > 1 ? '8px' : 0,
                                    }}
                                  >
                                    已绑定本章配图（导出 Word / PDF 自动嵌入）
                                  </div>
                                  {aiImageHistory.length > 1 && (
                                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                      {aiImageHistory.slice(0, 4).map((item, idx) => (
                                        <img
                                          key={idx}
                                          src={item.url}
                                          alt={item.prompt}
                                          onClick={() => void handleSelectHistoryImage(item.url)}
                                          style={{
                                            width: '48px',
                                            height: '34px',
                                            objectFit: 'cover',
                                            borderRadius: '4px',
                                            cursor: 'pointer',
                                            border:
                                              drawerPreviewUrl === item.url
                                                ? '2px solid var(--color-primary)'
                                                : '1px solid var(--color-border)',
                                          }}
                                        />
                                      ))}
                                    </div>
                                  )}
                                </div>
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
                      <div style={{ padding: isMobile ? '10px 14px 0' : '12px 20px 0' }}>
                        <div
                          className="bm-callout bm-callout-info"
                          style={{
                            padding: '10px 14px',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: '10px',
                          }}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', flex: isMobile ? '1 1 100%' : '1 1 320px', minWidth: 0, fontSize: '12.5px' }}>
                            <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <Info size={14} />
                              <span>标书正文质量提示（温和建议）</span>
                            </div>
                            {banned.length > 0 && (
                              <div>检出可替换套话：{banned.slice(0, 6).join('、')}</div>
                            )}
                            {placeholders > 0 && (
                              <div>正文含 {placeholders} 处「【待补】」占位信息，建议结合企业真实数据进行补充。</div>
                            )}
                            {lintWarnings.length > 0 && (
                              <div>{lintWarnings.slice(0, 3).join('；')}</div>
                            )}
                          </div>
                          <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveToolDrawer('expand');
                                setExpandMode('quantify');
                              }}
                              className="bm-btn bm-btn-soft bm-btn-sm"
                            >
                              <Wand2 size={12} />
                              <span>一键量化精修</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setChapterLint(null)}
                              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              title="忽略提示"
                            >
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {chapterSaveMsg && (
                    <div style={{ padding: '12px 20px 0' }}>
                      <div
                        className={`bm-callout ${
                          chapterSaveMsg.type === 'success'
                            ? 'bm-callout-success'
                            : 'bm-callout-danger'
                        }`}
                        style={{ alignItems: 'center', padding: '9px 12px' }}
                      >
                        {chapterSaveMsg.type === 'success' ? (
                          <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                        ) : (
                          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                        )}
                        <span>{chapterSaveMsg.text}</span>
                      </div>
                    </div>
                  )}

                  {/* 4.5 可折叠历史版本快照与一键回退面板（与工具栏抽屉互斥） */}
                  {activeToolDrawer === 'versions' && chapterVersions.length > 0 && !isCurrentChapterStreaming && (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px' : '14px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <History size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            本章历史版本快照（最近 5 版，支持一键回退）
                          </span>
                          <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            共 {chapterVersions.length} 版
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveToolDrawer('none');
                            setPreviewVersionId(null);
                          }}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          title="收起历史版本面板"
                        >
                          <X size={14} />
                        </button>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {chapterVersions.map((ver, idx) => {
                          const sourceMeta = getVersionSourceMeta(ver.source);
                          const isPreviewing = previewVersionId === ver.id;
                          const isRestoring = restoringVersionId === ver.id;
                          const previewText =
                            ver.preview?.trim() ||
                            (ver.content || '').replace(/\s+/g, ' ').trim().slice(0, 140);

                          return (
                            <div
                              key={ver.id}
                              style={{
                                padding: '11px 13px',
                                background: 'var(--color-surface)',
                                border: '1px solid var(--color-border)',
                                borderRadius: '8px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '7px',
                              }}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '10px',
                                  flexWrap: 'wrap',
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
                                  <span
                                    style={{
                                      fontSize: '12px',
                                      fontWeight: 700,
                                      color: idx === 0 ? 'var(--color-primary)' : 'var(--color-text)',
                                      fontVariantNumeric: 'tabular-nums',
                                    }}
                                  >
                                    #{idx + 1}
                                    {idx === 0 ? ' 最新备份' : ''}
                                  </span>
                                  <span className={`bm-badge ${sourceMeta.badgeClass}`}>
                                    {sourceMeta.label}
                                  </span>
                                  {ver.note && ver.note !== sourceMeta.label && (
                                    <span
                                      style={{
                                        fontSize: '12px',
                                        color: 'var(--color-text-body)',
                                        fontWeight: 500,
                                      }}
                                    >
                                      {ver.note}
                                    </span>
                                  )}
                                  {ver.created_at && (
                                    <span
                                      title={ver.created_at}
                                      style={{
                                        fontSize: '11.5px',
                                        color: 'var(--color-text-muted)',
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      {formatSnapshotTime(ver.created_at)}
                                    </span>
                                  )}
                                  <span
                                    className="bm-badge bm-badge-neutral"
                                    style={{ fontVariantNumeric: 'tabular-nums' }}
                                  >
                                    {(ver.word_count || 0).toLocaleString()} 字
                                  </span>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewVersionId((prev) => (prev === ver.id ? null : ver.id))
                                    }
                                    className={`bm-btn bm-btn-sm ${
                                      isPreviewing ? 'bm-btn-soft' : 'bm-btn-secondary'
                                    }`}
                                    style={{ height: '26px', padding: '0 9px', fontSize: '12px' }}
                                  >
                                    <Eye size={12} />
                                    {isPreviewing ? '收起全文' : '查看全文'}
                                  </button>

                                  <button
                                    type="button"
                                    disabled={isCurrentChapterStreaming || restoringVersionId !== null}
                                    onClick={() => void handleRestoreVersion(ver.id)}
                                    className="bm-btn bm-btn-primary bm-btn-sm"
                                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                                  >
                                    {isRestoring ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <RotateCcw size={12} />
                                    )}
                                    {isRestoring ? '回退中...' : '回退到此版本'}
                                  </button>
                                </div>
                              </div>

                              {previewText && (
                                <div
                                  style={{
                                    fontSize: '12px',
                                    color: 'var(--color-text-secondary)',
                                    lineHeight: 1.55,
                                    display: '-webkit-box',
                                    WebkitLineClamp: 2,
                                    WebkitBoxOrient: 'vertical',
                                    overflow: 'hidden',
                                  }}
                                >
                                  {previewText}
                                </div>
                              )}

                              {isPreviewing && (
                                <pre
                                  style={{
                                    margin: '2px 0 0 0',
                                    padding: '12px 14px',
                                    background: 'var(--color-surface-subtle)',
                                    border: '1px solid var(--color-border)',
                                    borderRadius: '7px',
                                    fontSize: '12.5px',
                                    lineHeight: 1.65,
                                    fontFamily: 'inherit',
                                    color: 'var(--color-text-body)',
                                    whiteSpace: 'pre-wrap',
                                    wordBreak: 'break-word',
                                    maxHeight: '280px',
                                    overflowY: 'auto',
                                  }}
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

                  {/* 4.7 批量任务后台配图非阻断温和状态条 */}
                  {isSelectedChapterBatchIllustrating &&
                    !chapterIllustrationUrl &&
                    !isSelectedChapterBatchGenerating &&
                    !isSelectedChapterStreaming && (
                      <div style={{ padding: '12px 20px 0' }}>
                        <div
                          className="bm-callout bm-callout-info"
                          style={{ alignItems: 'center', padding: '9px 14px', gap: '8px' }}
                        >
                          <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                          <span style={{ fontSize: '12.5px' }}>
                            正文已可读，后台正在生成本章 AI 配图...
                          </span>
                        </div>
                      </div>
                    )}

                  {/* 5. 正文阅读与编辑主体区 */}
                  {isSelectedChapterBatchGenerating && !isSelectedChapterStreaming ? (
                    <div className="bm-empty" style={{ padding: '76px 24px', gap: '12px' }}>
                      <Loader2 size={24} className="animate-spin" color="var(--color-primary)" />
                      <div style={{ fontSize: '14.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                        {(selectedBatchActiveChapter?.chars || 0) > 0
                          ? `正在撰写本章 · 已产出 ${selectedBatchActiveChapter!.chars.toLocaleString()} 字`
                          : '正在撰写本章正文...'}
                      </div>
                      <span style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', maxWidth: '460px', lineHeight: 1.6 }}>
                        生成完成后将自动展示正文内容，期间您可以随时点击左侧查看其他已完成章节。
                      </span>
                    </div>
                  ) : chapterLoading && !isSelectedChapterStreaming ? (
                    <div className="bm-empty" style={{ padding: '76px 24px', gap: '10px' }}>
                      <Loader2 size={22} className="animate-spin" color="var(--color-primary)" />
                      <span style={{ fontSize: '13px' }}>正在加载本章正文...</span>
                    </div>
                  ) : !isSelectedChapterStreaming && !streamContent && !manualEditMode ? (
                    <div className="bm-empty" style={{ padding: '72px 24px' }}>
                      <PenTool size={30} color="var(--color-text-muted)" style={{ marginBottom: '12px' }} />
                      <div
                        style={{
                          fontSize: '15px',
                          fontWeight: 600,
                          color: 'var(--color-text)',
                          marginBottom: '6px',
                        }}
                      >
                        本章尚未生成正文
                      </div>
                      <p
                        style={{
                          fontSize: '13px',
                          color: 'var(--color-text-secondary)',
                          maxWidth: '460px',
                          margin: '0 auto 20px',
                          lineHeight: 1.65,
                        }}
                      >
                        点击下方由 AI 撰写初稿，或直接手动编写与粘贴。
                      </p>
                      <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          disabled={batchRunning || !selectedChapterId}
                          onClick={() =>
                            void handleStreamGenerate(selectedChapterId, {
                              revisionInstruction: revisionInstruction.trim() || undefined,
                              useExistingContent: false,
                            })
                          }
                          className="bm-btn bm-btn-primary"
                        >
                          <Sparkles size={14} /> AI 撰写本章正文
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setManualEditMode(true);
                            setTimeout(() => manualEditorRef.current?.focus(), 0);
                          }}
                          className="bm-btn bm-btn-secondary"
                        >
                          <Edit3 size={14} /> 直接手动编写 / 粘贴
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveToolDrawer('supplement')}
                          className="bm-btn bm-btn-ghost"
                        >
                          <FileText size={14} /> 先补充本章素材
                        </button>
                      </div>
                    </div>
                  ) : manualEditMode && !isSelectedChapterStreaming ? (
                    <div
                      style={{
                        padding: isMobile ? '12px 14px 16px' : '16px 24px 20px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '8px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                          编辑正文源码；可将光标定位到目标处，快捷插入企业占位符、证照原件贴图位或配图标记。
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <div ref={placeholderMenuRef} style={{ position: 'relative' }}>
                            <button
                              type="button"
                              onClick={() => setShowPlaceholderMenu((prev) => !prev)}
                              aria-expanded={showPlaceholderMenu}
                              className={`bm-btn bm-btn-sm ${showPlaceholderMenu ? 'bm-btn-primary' : 'bm-btn-soft'}`}
                              style={{ height: isMobile ? '30px' : '26px', padding: '0 10px', fontSize: '12px' }}
                            >
                              <Building2 size={12} />
                              <span>插入企业字段 / 证照</span>
                              <ChevronDown size={12} />
                            </button>

                            {showPlaceholderMenu && (
                              <>
                                {isMobile && (
                                  <div
                                    aria-hidden="true"
                                    onClick={() => setShowPlaceholderMenu(false)}
                                    style={{
                                      position: 'fixed',
                                      inset: 0,
                                      zIndex: 139,
                                      background: 'rgba(15, 23, 42, 0.35)',
                                    }}
                                  />
                                )}
                                <div
                                  role="dialog"
                                  aria-label="快捷插入企业字段与证照标签"
                                  style={
                                    isMobile
                                      ? {
                                          position: 'fixed',
                                          left: '12px',
                                          right: '12px',
                                          bottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
                                          width: 'min(430px, calc(100vw - 24px))',
                                          maxWidth: 'calc(100vw - 24px)',
                                          maxHeight: '72dvh',
                                          margin: '0 auto',
                                          zIndex: 140,
                                          background: 'var(--color-surface)',
                                          border: '1px solid var(--color-border)',
                                          borderRadius: '12px',
                                          boxShadow: 'var(--shadow-popover)',
                                          padding: '12px',
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: '8px',
                                        }
                                      : {
                                          position: 'absolute',
                                          top: 'calc(100% + 6px)',
                                          right: 0,
                                          width: 'min(430px, calc(100vw - 24px))',
                                          maxWidth: 'calc(100vw - 24px)',
                                          zIndex: 40,
                                          background: 'var(--color-surface)',
                                          border: '1px solid var(--color-border)',
                                          borderRadius: '10px',
                                          boxShadow: 'var(--shadow-popover)',
                                          padding: '10px',
                                          display: 'flex',
                                          flexDirection: 'column',
                                          gap: '8px',
                                        }
                                  }
                                >
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                                  <div className="bm-segmented" style={{ flex: 1 }}>
                                    <button
                                      type="button"
                                      onClick={() => setPlaceholderMenuTab('company')}
                                      className={`bm-segmented-item${placeholderMenuTab === 'company' ? ' is-active' : ''}`}
                                      style={{ flex: 1, height: '26px', fontSize: '12px' }}
                                    >
                                      企业字段 {'{{...}}'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setPlaceholderMenuTab('cert')}
                                      className={`bm-segmented-item${placeholderMenuTab === 'cert' ? ' is-active' : ''}`}
                                      style={{ flex: 1, height: '26px', fontSize: '12px' }}
                                    >
                                      证照原件 [[证照:...]]
                                    </button>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => setShowPlaceholderMenu(false)}
                                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                                    title="关闭菜单"
                                  >
                                    <X size={13} />
                                  </button>
                                </div>

                                <div style={{ maxHeight: isMobile ? 'calc(72dvh - 110px)' : '280px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', paddingRight: '2px' }}>
                                  {placeholderMenuTab === 'company' ? (
                                    <>
                                      <div>
                                        <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '5px' }}>
                                          企业基础信息（导出时自动从企业档案本地填充）
                                        </div>
                                        <div
                                          style={{
                                            display: 'grid',
                                            gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                                            gap: '5px',
                                          }}
                                        >
                                          {COMPANY_QUICK_INSERT_ITEMS.filter((it) => it.group === 'basic').map((item) => (
                                            <button
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                              style={{
                                                display: 'flex',
                                                flexDirection: 'column',
                                                alignItems: 'flex-start',
                                                gap: '1px',
                                                padding: '5px 8px',
                                                borderRadius: '6px',
                                                border: '1px solid var(--color-border)',
                                                background: 'var(--color-surface-subtle)',
                                                cursor: 'pointer',
                                                textAlign: 'left',
                                              }}
                                            >
                                              <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text)' }}>
                                                {item.label}
                                              </span>
                                              <code style={{ fontSize: '10.5px', color: 'var(--color-primary)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                                                {item.snippet}
                                              </code>
                                            </button>
                                          ))}
                                        </div>
                                      </div>

                                      <div>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '11px', fontWeight: 600, color: '#6d28d9', marginBottom: '5px' }}>
                                          <Lock size={11} />
                                          <span>本地敏感身份信息（永不传 AI / 向量库，仅导出本地写入）</span>
                                        </div>
                                        <div
                                          style={{
                                            display: 'grid',
                                            gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(2, minmax(0, 1fr))',
                                            gap: '5px',
                                          }}
                                        >
                                          {COMPANY_QUICK_INSERT_ITEMS.filter((it) => it.group === 'sensitive').map((item) => (
                                            <button
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                              style={{
                                                display: 'flex',
                                                flexDirection: 'column',
                                                alignItems: 'flex-start',
                                                gap: '1px',
                                                padding: '5px 8px',
                                                borderRadius: '6px',
                                                border: '1px solid #ddd6fe',
                                                background: '#f5f3ff',
                                                cursor: 'pointer',
                                                textAlign: 'left',
                                                gridColumn: !isMobile && item.blockLine ? 'span 2' : undefined,
                                              }}
                                            >
                                              <span style={{ fontSize: '12px', fontWeight: 500, color: '#5b21b6' }}>
                                                {item.label}
                                              </span>
                                              <code style={{ fontSize: '10.5px', color: '#6d28d9', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                                                {item.snippet}
                                              </code>
                                            </button>
                                          ))}
                                        </div>
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div>
                                        <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '5px' }}>
                                          主体与身份证明（导出时自动居中贴图并加防盗水印）
                                        </div>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                                          {CERT_QUICK_INSERT_ITEMS.filter((it) => it.group === 'cert_core').map((item) => (
                                            <button
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                              style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'space-between',
                                                flexWrap: 'wrap',
                                                gap: '6px 8px',
                                                padding: '6px 9px',
                                                borderRadius: '6px',
                                                border: item.sensitive ? '1px solid #ddd6fe' : '1px solid var(--color-teal-border)',
                                                background: item.sensitive ? '#faf8ff' : 'var(--color-teal-light)',
                                                cursor: 'pointer',
                                                textAlign: 'left',
                                              }}
                                            >
                                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--color-text)' }}>
                                                {item.sensitive ? <Lock size={11} color="#6d28d9" /> : <Stamp size={11} color="var(--color-teal)" />}
                                                <span>{item.label}</span>
                                              </span>
                                              <code style={{ fontSize: '10.5px', color: item.sensitive ? '#6d28d9' : 'var(--color-teal)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                                                {item.snippet}
                                              </code>
                                            </button>
                                          ))}
                                        </div>
                                      </div>

                                      <div>
                                        <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '5px' }}>
                                          体系认证与资质证明
                                        </div>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                                          {CERT_QUICK_INSERT_ITEMS.filter((it) => it.group === 'cert_qual').map((item) => (
                                            <button
                                              key={item.snippet}
                                              type="button"
                                              onClick={() => handleInsertPlaceholderSnippet(item.snippet, item.blockLine)}
                                              style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                justifyContent: 'space-between',
                                                flexWrap: 'wrap',
                                                gap: '6px 8px',
                                                padding: '6px 9px',
                                                borderRadius: '6px',
                                                border: '1px solid var(--color-border)',
                                                background: 'var(--color-surface-subtle)',
                                                cursor: 'pointer',
                                                textAlign: 'left',
                                              }}
                                            >
                                              <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--color-text)' }}>
                                                {item.label}
                                              </span>
                                              <code style={{ fontSize: '10.5px', color: 'var(--color-teal)', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}>
                                                {item.snippet}
                                              </code>
                                            </button>
                                          ))}
                                        </div>
                                      </div>
                                    </>
                                  )}
                                </div>

                                <div
                                  style={{
                                    paddingTop: '7px',
                                    borderTop: '1px solid var(--color-border)',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    flexWrap: 'wrap',
                                    gap: '8px',
                                    fontSize: '11.5px',
                                    color: 'var(--color-text-secondary)',
                                  }}
                                >
                                  <span>暗标模式下导出时自动屏蔽全部企业占位符与证照</span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setShowPlaceholderMenu(false);
                                      navigate(
                                        buildKnowledgeJumpRoute(placeholderMenuTab === 'cert' ? 'assets' : 'profile'),
                                      );
                                    }}
                                    className="bm-btn bm-btn-ghost bm-btn-sm"
                                    style={{ height: '22px', padding: '0 6px', fontSize: '11.5px', color: 'var(--color-primary)' }}
                                  >
                                    <span>管理档案/证照</span>
                                    <ArrowRight size={11} />
                                  </button>
                                </div>
                              </div>
                              </>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={handleInsertIllustrationPlaceholder}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: isMobile ? '30px' : '26px', padding: '0 10px', fontSize: '12px' }}
                          >
                            <ImageIcon size={12} /> 在光标处插入 [插图位置]
                          </button>
                        </div>
                      </div>
                      <textarea
                        ref={manualEditorRef}
                        value={streamContent}
                        onChange={(e) => {
                          setStreamContent(e.target.value);
                          setContentDirty(true);
                        }}
                        placeholder="在此直接输入、补充修改或粘贴本章正文内容，完成后点击右上角「保存正文修改」..."
                        className="bm-textarea"
                        style={{
                          minHeight: isMobile ? '52dvh' : '500px',
                          padding: isMobile ? '12px 14px' : '16px 18px',
                          fontSize: isMobile ? '16px' : '14px',
                          lineHeight: 1.75,
                          color: 'var(--color-text)',
                          borderColor: 'var(--color-border)',
                        }}
                      />
                    </div>
                  ) : isSelectedChapterStreaming ? (
                    <div
                      style={{
                        padding: isMobile ? '16px 14px' : '24px 28px',
                        minHeight: isMobile ? '280px' : '440px',
                        maxHeight: isMobile ? '65dvh' : '680px',
                        overflowY: 'auto',
                        WebkitOverflowScrolling: 'touch',
                        fontSize: '14px',
                        lineHeight: 1.75,
                        whiteSpace: 'pre-wrap',
                        overflowWrap: 'anywhere',
                        color: 'var(--color-text-body)',
                        letterSpacing: '0.01em',
                      }}
                    >
                      {streamContent}
                      <span style={{ animation: 'blink 1s infinite', color: 'var(--color-primary)' }}>
                        ▊
                      </span>
                    </div>
                  ) : (
                    <div
                      style={{
                        padding: isMobile ? '14px 16px' : '22px 28px',
                        minHeight: isMobile ? '260px' : '440px',
                        maxHeight: isMobile ? 'none' : '720px',
                        overflowY: isMobile ? 'visible' : 'auto',
                        overflowWrap: 'anywhere',
                        color: 'var(--color-text-body)',
                        letterSpacing: '0.01em',
                      }}
                    >
                      <ChapterRichPreview
                        content={streamContent}
                        chapterTitle={selectedChapter?.title || ''}
                        illustrationUrl={chapterIllustrationUrl}
                        aiImageLoading={aiImageLoading}
                        onGenerateForPlaceholder={(title) => {
                          setActiveToolDrawer('illustration');
                          void handleGenerateAiImage(title);
                        }}
                        onOpenIllustrationSettings={() => setActiveToolDrawer('illustration')}
                        onOpenAssetSlot={(slotKey) => navigate(buildKnowledgeJumpRoute('assets', slotKey))}
                        onOpenCompanyProfile={(sensitive) =>
                          navigate(buildKnowledgeJumpRoute(sensitive ? 'profile_sensitive' : 'profile'))
                        }
                      />
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          次要视图: 阶段闸门确认（高级流程放行）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'gate' && (
        <div className="bm-card bm-card-pad">
          <div className="bm-card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <Shield size={16} color="var(--color-primary)" />
                阶段闸门确认
              </h3>
              {gates.length > 0 && (
                <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  已确认 {confirmedGatesCount}/{gates.length}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setActiveSection('outline')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              返回标书工作台
            </button>
          </div>
          <p
            style={{
              fontSize: '13px',
              color: 'var(--color-text-secondary)',
              marginBottom: '16px',
              lineHeight: 1.6,
            }}
          >
            人工核对各阶段成果后点击「确认通过」留痕。
          </p>

          {gates.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {gates.map((gate, idx) => {
                const isConfirmed = gate.status === 'confirmed';
                const isBlocked = gate.status === 'blocked';
                const accentColor = isConfirmed
                  ? 'var(--color-success)'
                  : isBlocked
                  ? 'var(--color-danger)'
                  : 'var(--color-border-strong)';

                return (
                  <div
                    key={gate.stage}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '15px 18px',
                      border: '1px solid var(--color-border)',
                      borderLeft: `3px solid ${accentColor}`,
                      borderRadius: '10px',
                      background: 'var(--color-surface)',
                      gap: '14px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: isMobile ? '1 1 100%' : '1 1 360px', minWidth: 0 }}>
                      <div
                        style={{
                          width: '30px',
                          height: '30px',
                          borderRadius: '50%',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: isConfirmed
                            ? 'var(--color-success-light)'
                            : isBlocked
                            ? 'var(--color-danger-light)'
                            : 'var(--color-surface-muted)',
                          color: isConfirmed
                            ? 'var(--color-success)'
                            : isBlocked
                            ? 'var(--color-danger)'
                            : 'var(--color-text-secondary)',
                          border: `1px solid ${
                            isConfirmed
                              ? 'var(--color-success-border)'
                              : isBlocked
                              ? 'var(--color-danger-border)'
                              : 'var(--color-border)'
                          }`,
                          fontSize: '13px',
                          fontWeight: 700,
                          fontVariantNumeric: 'tabular-nums',
                          flexShrink: 0,
                          marginTop: '1px',
                        }}
                      >
                        {isConfirmed ? <Check size={14} strokeWidth={2.5} /> : idx + 1}
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 600, fontSize: '14px', color: 'var(--color-text)' }}>
                          {gate.label}
                        </div>
                        {gate.items && gate.items.length > 0 && (
                          <div
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              marginTop: '4px',
                              lineHeight: 1.5,
                            }}
                          >
                            检查项：{gate.items.join('、')}
                          </div>
                        )}
                        {(() => {
                          const preview = getGatePreview(gate.stage);
                          if (!preview) return null;
                          return (
                            <div
                              style={{
                                marginTop: '6px',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '10px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <span style={{ fontSize: '12.5px', color: 'var(--color-text-body)' }}>
                                {preview.text}
                              </span>
                              {preview.jumpTo && gate.status === 'pending' && (
                                <button
                                  type="button"
                                  disabled={preview.jumpTo === 'generate' && chapters.length === 0}
                                  title={
                                    preview.jumpTo === 'generate' && chapters.length === 0
                                      ? '请先在「① 大纲编排与评分覆盖」中生成或保存标书大纲'
                                      : undefined
                                  }
                                  onClick={() => {
                                    if (preview.jumpTo === 'generate' && chapters.length === 0) return;
                                    requestSectionChange(preview.jumpTo!);
                                  }}
                                  className="bm-btn bm-btn-soft bm-btn-sm"
                                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                                >
                                  {preview.jumpLabel}
                                </button>
                              )}
                            </div>
                          );
                        })()}
                        {isConfirmed && gate.review?.timestamp && (
                          <div
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-success)',
                              marginTop: '5px',
                            }}
                          >
                            {gate.review.reviewer ? `${gate.review.reviewer} ` : ''}于{' '}
                            {new Date(gate.review.timestamp).toLocaleString()} 确认
                            {gate.review.notes ? `：${gate.review.notes}` : ''}
                          </div>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      <span
                        className={`bm-badge ${
                          isConfirmed
                            ? 'bm-badge-success'
                            : isBlocked
                            ? 'bm-badge-danger'
                            : 'bm-badge-neutral'
                        }`}
                      >
                        {isConfirmed ? '已确认' : isBlocked ? '已阻断' : '待确认'}
                      </span>
                      {gate.status === 'pending' && (() => {
                        const readinessError = getGateReadinessError(gate.stage);
                        return (
                          <button
                            type="button"
                            disabled={Boolean(readinessError)}
                            title={readinessError || '确认该阶段产出审核通过'}
                            onClick={() => void handleConfirmGate(gate.stage)}
                            className="bm-btn bm-btn-primary bm-btn-sm"
                          >
                            {readinessError ? '待产出就绪' : '确认通过'}
                          </button>
                        );
                      })()}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="bm-empty" style={{ padding: '40px 20px' }}>
              <Shield size={28} color="var(--color-text-muted)" style={{ marginBottom: '8px' }} />
              <span style={{ fontSize: '13px' }}>暂无闸门信息，请先选择项目并生成大纲</span>
            </div>
          )}
        </div>
      )}

      {/* 全局错误提示条 */}
      {error && (
        <div
          className="bm-callout bm-callout-danger"
          style={{
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <AlertTriangle size={15} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError('')}
            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            style={{ color: 'var(--color-danger)' }}
            title="关闭提示"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 覆盖大纲确认弹窗 */}
      {showOverwriteConfirm && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            padding: '12px',
            background: 'rgba(15, 23, 42, 0.42)',
            backdropFilter: 'blur(2px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
          }}
        >
          <div
            className="bm-card bm-card-pad"
            style={{
              width: 'min(440px, calc(100vw - 24px))',
              maxWidth: 'calc(100vw - 24px)',
              maxHeight: '90dvh',
              overflowY: 'auto',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            <h3
              className="bm-section-title"
              style={{ fontSize: '16px', marginBottom: '10px' }}
            >
              <AlertTriangle size={18} color="var(--color-warning)" />{' '}
              {pendingConfirmAction?.type === 'save_outline'
                ? '确认保存大纲并删除章节'
                : pendingConfirmAction?.type === 'switch_section'
                  ? '大纲有未保存修改'
                  : pendingConfirmAction?.type === 'switch_chapter'
                    ? '当前章节有未保存修改'
                    : pendingConfirmAction?.type === 'batch_force_regenerate'
                      ? '确认批量重新生成全部章节'
                      : pendingConfirmAction?.type === 'generate_outline' &&
                          pendingConfirmAction.feedback
                        ? '确认按意见重写大纲'
                        : '覆盖大纲确认'}
            </h3>
            <p
              style={{
                fontSize: '13px',
                color: 'var(--color-text-secondary)',
                lineHeight: 1.7,
                whiteSpace: 'pre-line',
                marginBottom: '18px',
              }}
            >
              {overwriteMsg}
            </p>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => {
                  setShowOverwriteConfirm(false);
                  setPendingConfirmAction(null);
                }}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                {pendingConfirmAction?.type === 'switch_section'
                  ? '留在大纲页'
                  : pendingConfirmAction?.type === 'switch_chapter'
                    ? '留在本章'
                    : '取消'}
              </button>
              <button
                type="button"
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
                    setSelectedChapterId(action.chapterId);
                  } else if (action?.type === 'batch_force_regenerate') {
                    void handleBatchGenerate(true);
                  } else if (action?.type === 'generate_outline') {
                    void doGenerateOutline({ feedback: action.feedback });
                  } else {
                    void doGenerateOutline();
                  }
                }}
                className="bm-btn bm-btn-danger bm-btn-sm"
              >
                {pendingConfirmAction?.type === 'save_outline'
                  ? '确认删除并保存大纲'
                  : pendingConfirmAction?.type === 'replace_structure' ||
                      pendingConfirmAction?.type === 'replace_structure_async'
                    ? '确认覆盖并替换大纲'
                    : pendingConfirmAction?.type === 'switch_section'
                      ? '继续切换'
                      : pendingConfirmAction?.type === 'switch_chapter'
                        ? '放弃修改并切换'
                        : pendingConfirmAction?.type === 'batch_force_regenerate'
                          ? '确认重新生成全部章节'
                          : pendingConfirmAction?.type === 'generate_outline' &&
                              pendingConfirmAction.feedback
                            ? '确认覆盖并按意见重写'
                            : '确认覆盖并重新生成'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        .bm-outline-row {
          border: 1px solid transparent;
          transition: background-color var(--transition-fast), border-color var(--transition-fast);
        }
        .bm-outline-row:hover {
          background: var(--color-surface-subtle);
        }
        .bm-outline-row.is-editing {
          background: var(--color-primary-light);
          border-color: var(--color-primary-border);
        }
        .bm-outline-actions {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          opacity: 0.42;
          flex-shrink: 0;
          transition: opacity var(--transition-fast);
        }
        .bm-outline-row:hover .bm-outline-actions,
        .bm-outline-row:focus-within .bm-outline-actions {
          opacity: 1;
        }
        @media (max-width: 767px) {
          .bm-outline-actions {
            opacity: 0.9;
          }
        }
        .bm-outline-delete-btn:hover:not(:disabled) {
          background: var(--color-danger-light);
          color: var(--color-danger);
        }
        .bm-chapter-item {
          width: 100%;
          text-align: left;
          padding: 9px 11px;
          border-radius: 8px;
          border: 1px solid transparent;
          background: transparent;
          transition: background-color var(--transition-fast), border-color var(--transition-fast),
            box-shadow var(--transition-fast);
        }
        .bm-chapter-item:hover:not(:disabled):not(.is-active) {
          background: var(--color-surface-subtle);
          border-color: var(--color-border);
        }
        .bm-chapter-item.is-active {
          background: #f8fbff;
          border-color: var(--color-primary-border);
          box-shadow: inset 3px 0 0 var(--color-primary);
        }
        @keyframes blink {
          0%, 50% { opacity: 1; }
          51%, 100% { opacity: 0; }
        }
        .animate-spin {
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  );
}
