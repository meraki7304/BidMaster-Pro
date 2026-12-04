import type {
  DocumentStructureData,
  DocumentStructureFile,
  FormatSpecAttachment,
  FormatSpecData,
  InterpretDocumentItem,
  InterpretSectionItem,
  TenderSourceRef,
} from '../services/api';

function toPositiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return undefined;
}

export function normalizeSourceRef(raw: unknown): TenderSourceRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const doc_id = typeof obj.doc_id === 'string' && obj.doc_id.trim() ? obj.doc_id.trim() : undefined;
  const file_name =
    typeof obj.file_name === 'string' && obj.file_name.trim() ? obj.file_name.trim() : undefined;
  const page = toPositiveInt(obj.page);
  let line_range: [number, number] | null | undefined;
  if (Array.isArray(obj.line_range) && obj.line_range.length >= 2) {
    const start = toPositiveInt(obj.line_range[0]);
    const end = toPositiveInt(obj.line_range[1]);
    if (start && end) {
      line_range = [start, end];
    }
  }
  const quote = typeof obj.quote === 'string' && obj.quote.trim() ? obj.quote.trim() : undefined;
  const verified = typeof obj.verified === 'boolean' ? obj.verified : undefined;
  if (!doc_id && !file_name && !page && !line_range && !quote) return null;
  return {
    ...(doc_id ? { doc_id } : {}),
    ...(file_name ? { file_name } : {}),
    ...(page !== null ? { page } : {}),
    ...(line_range ? { line_range } : {}),
    ...(quote ? { quote } : {}),
    ...(verified !== undefined ? { verified } : {}),
  };
}

export function formatSourceBadgeLabel(source: TenderSourceRef | null | undefined): string {
  if (!source) return '';
  const fileName = source.file_name?.trim() || '';
  const page = toPositiveInt(source.page);
  if (fileName && page) return `${fileName} · 第 ${page} 页`;
  if (fileName) return fileName;
  if (page) return `P${page}`;
  return '';
}

export function formatPageRangeLabel(
  pageStart?: number | null,
  pageEnd?: number | null,
): string {
  const start = toPositiveInt(pageStart);
  const end = toPositiveInt(pageEnd);
  if (start && end) {
    return start === end ? `P${start}` : `P${Math.min(start, end)}–P${Math.max(start, end)}`;
  }
  if (start) return `P${start}`;
  if (end) return `P${end}`;
  return '';
}

export function formatPageCountLabel(
  pageCount?: number | null,
  pageEstimated?: boolean,
): string {
  const n = toPositiveInt(pageCount);
  if (!n) return '';
  return pageEstimated ? `约 ${n} 页` : `${n} 页`;
}

export function formatCharCountLabel(charCount?: number): string {
  const n = toNonNegativeInt(charCount);
  if (n === undefined || n <= 0) return '';
  if (n >= 10000) {
    const rounded = Math.round(n / 1000) / 10;
    return `${rounded.toFixed(1).replace(/\.0$/, '')} 万字`;
  }
  return `${n.toLocaleString()} 字`;
}

export function formatDocumentStatsSummary(doc: {
  page_count?: number | null;
  page_estimated?: boolean;
  char_count?: number;
  table_count?: number;
  section_count?: number;
}): string[] {
  const parts: string[] = [];
  const pageLabel = formatPageCountLabel(doc.page_count, doc.page_estimated);
  if (pageLabel) parts.push(pageLabel);
  const charLabel = formatCharCountLabel(doc.char_count);
  if (charLabel) parts.push(charLabel);
  const tableCount = toNonNegativeInt(doc.table_count);
  if (tableCount !== undefined && tableCount > 0) {
    parts.push(`${tableCount} 个表格`);
  }
  const sectionCount = toNonNegativeInt(doc.section_count);
  if (sectionCount !== undefined && sectionCount > 0) {
    parts.push(`${sectionCount} 节`);
  }
  return parts;
}

export function normalizeSectionItem(raw: unknown): InterpretSectionItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  if (!title) return null;
  const levelRaw = toPositiveInt(obj.level);
  const level = levelRaw ? Math.min(Math.max(levelRaw, 1), 6) : 1;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
  const doc_id = typeof obj.doc_id === 'string' && obj.doc_id.trim() ? obj.doc_id.trim() : undefined;
  const file_name =
    typeof obj.file_name === 'string' && obj.file_name.trim() ? obj.file_name.trim() : undefined;
  const page_start = toPositiveInt(obj.page_start);
  const page_end = toPositiveInt(obj.page_end);
  return {
    ...(id ? { id } : {}),
    title,
    level,
    ...(doc_id ? { doc_id } : {}),
    ...(file_name ? { file_name } : {}),
    ...(page_start !== null ? { page_start } : {}),
    ...(page_end !== null ? { page_end } : {}),
  };
}

export function resolveDocumentStructure(params: {
  documentStructure?: DocumentStructureData | null;
  rawDimensions?: Record<string, unknown> | null;
  fallbackSections?: InterpretSectionItem[] | null;
  fallbackDocs?: InterpretDocumentItem[] | null;
}): DocumentStructureData {
  const rawCandidate =
    params.documentStructure ??
    (params.rawDimensions &&
    typeof params.rawDimensions._document_structure === 'object' &&
    params.rawDimensions._document_structure !== null &&
    !Array.isArray(params.rawDimensions._document_structure)
      ? (params.rawDimensions._document_structure as DocumentStructureData)
      : null);

  const docs = Array.isArray(params.fallbackDocs) ? params.fallbackDocs : [];
  const docById = new Map<string, InterpretDocumentItem>();
  const docByName = new Map<string, InterpretDocumentItem>();
  for (const d of docs) {
    if (d.id) docById.set(d.id, d);
    if (d.file_name) docByName.set(d.file_name, d);
  }

  let files: DocumentStructureFile[] = [];

  if (rawCandidate && Array.isArray(rawCandidate.files) && rawCandidate.files.length > 0) {
    files = rawCandidate.files
      .filter((f): f is DocumentStructureFile => Boolean(f && typeof f === 'object'))
      .map((f, idx) => {
        const matchedDoc =
          (f.doc_id ? docById.get(f.doc_id) : undefined) ||
          (f.file_name ? docByName.get(f.file_name) : undefined);
        const sections = Array.isArray(f.sections)
          ? f.sections
              .map(normalizeSectionItem)
              .filter((s): s is InterpretSectionItem => s !== null)
          : [];
        return {
          doc_id: f.doc_id || matchedDoc?.id || `file-${idx + 1}`,
          file_name: f.file_name || matchedDoc?.file_name || `招标文件 ${idx + 1}`,
          page_count: f.page_count ?? matchedDoc?.page_count ?? null,
          page_estimated: f.page_estimated ?? matchedDoc?.page_estimated ?? false,
          ...(f.has_page_anchors !== undefined
            ? { has_page_anchors: Boolean(f.has_page_anchors) }
            : matchedDoc?.has_page_anchors !== undefined
              ? { has_page_anchors: Boolean(matchedDoc.has_page_anchors) }
              : {}),
          char_count: f.char_count ?? matchedDoc?.char_count,
          table_count: f.table_count ?? matchedDoc?.table_count,
          sections,
        };
      });
  } else {
    const normalizedSections = Array.isArray(params.fallbackSections)
      ? params.fallbackSections
          .map(normalizeSectionItem)
          .filter((s): s is InterpretSectionItem => s !== null)
      : [];

    if (normalizedSections.length > 0) {
      const grouped = new Map<string, DocumentStructureFile>();
      const singleFallbackDoc = docs.length === 1 ? docs[0] : undefined;

      for (const sec of normalizedSections) {
        const matchedDoc =
          (sec.doc_id ? docById.get(sec.doc_id) : undefined) ||
          (sec.file_name ? docByName.get(sec.file_name) : undefined) ||
          (!sec.doc_id && !sec.file_name ? singleFallbackDoc : undefined);
        const key = matchedDoc?.id || sec.doc_id || sec.file_name || '__default__';
        const existing = grouped.get(key);
        if (existing) {
          existing.sections = [...(existing.sections || []), sec];
        } else {
          grouped.set(key, {
            doc_id: matchedDoc?.id || sec.doc_id || key,
            file_name:
              matchedDoc?.file_name ||
              sec.file_name ||
              (docs.length > 1 ? '已识别招标文档目录' : '招标文件目录'),
            page_count: matchedDoc?.page_count ?? null,
            page_estimated: matchedDoc?.page_estimated ?? false,
            char_count: matchedDoc?.char_count,
            table_count: matchedDoc?.table_count,
            sections: [sec],
          });
        }
      }
      files = Array.from(grouped.values());
    } else if (docs.length > 0) {
      files = docs.map((d) => ({
        doc_id: d.id,
        file_name: d.file_name,
        page_count: d.page_count ?? null,
        page_estimated: d.page_estimated ?? false,
        char_count: d.char_count,
        table_count: d.table_count,
        sections: [],
      }));
    }
  }

  const totalFiles =
    typeof rawCandidate?.total_files === 'number' && rawCandidate.total_files > 0
      ? rawCandidate.total_files
      : files.length;
  const computedPages = files.reduce((sum, f) => sum + (toPositiveInt(f.page_count) || 0), 0);
  const totalPages =
    typeof rawCandidate?.total_pages === 'number' && rawCandidate.total_pages > 0
      ? rawCandidate.total_pages
      : computedPages;
  const computedSections = files.reduce((sum, f) => sum + (f.sections?.length || 0), 0);
  const totalSections =
    typeof rawCandidate?.total_sections === 'number' && rawCandidate.total_sections > 0
      ? rawCandidate.total_sections
      : computedSections;

  return {
    files,
    total_files: totalFiles,
    total_pages: totalPages,
    total_sections: totalSections,
  };
}

export function resolveFormatSpec(params: {
  formatSpec?: FormatSpecData | null;
  rawDimensions?: Record<string, unknown> | null;
}): FormatSpecData | null {
  const rawCandidate =
    params.formatSpec ??
    (params.rawDimensions &&
    typeof params.rawDimensions._format_spec === 'object' &&
    params.rawDimensions._format_spec !== null &&
    !Array.isArray(params.rawDimensions._format_spec)
      ? (params.rawDimensions._format_spec as FormatSpecData)
      : null);

  if (!rawCandidate || typeof rawCandidate !== 'object') return null;

  const volumes = Array.isArray(rawCandidate.volumes)
    ? rawCandidate.volumes.map((v) => String(v ?? '').trim()).filter(Boolean)
    : [];
  const required_chapters = Array.isArray(rawCandidate.required_chapters)
    ? rawCandidate.required_chapters.map((v) => String(v ?? '').trim()).filter(Boolean)
    : [];
  const required_attachments: FormatSpecAttachment[] = Array.isArray(rawCandidate.required_attachments)
    ? rawCandidate.required_attachments
        .filter((item): item is FormatSpecAttachment => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          code: String(item.code ?? '').trim(),
          name: String(item.name ?? '').trim(),
          full_title: String(item.full_title ?? item.name ?? item.code ?? '').trim(),
          volume: item.volume ? String(item.volume).trim() : undefined,
          chapter_type: item.chapter_type ? String(item.chapter_type).trim() : undefined,
        }))
        .filter((item) => Boolean(item.full_title || item.code || item.name))
    : [];
  const format_tree = Array.isArray(rawCandidate.format_tree) ? rawCandidate.format_tree : [];
  const has_strict_format = Boolean(rawCandidate.has_strict_format);

  if (
    !has_strict_format &&
    volumes.length === 0 &&
    required_chapters.length === 0 &&
    required_attachments.length === 0 &&
    format_tree.length === 0
  ) {
    return null;
  }

  return {
    has_strict_format,
    volumes,
    required_chapters,
    required_attachments,
    format_tree,
  };
}

/** 严格门控：仅在完成 AI 解读且存在已解析文档后，才允许向招标文件提问 */
export function canUseInterpretQa(hasInterpretResult: boolean, parsedDocCount: number): boolean {
  return Boolean(hasInterpretResult) && parsedDocCount > 0;
}

export type ChapterTopGenerateAction =
  | 'generate_fresh'
  | 'rewrite_with_instruction'
  | 'confirm_overwrite_fresh';

/**
 * 判定章节工作台顶栏主按钮动作，严防已有正文时静默丢弃旧稿与修改意见：
 * - 无正文 -> 直接首次生成
 * - 有正文且填写了修改意见 -> 优先基于旧正文按修改意见增量重写
 * - 有正文且未填修改意见 -> 弹出覆盖确认框，防止误触毁稿
 */
export function resolveChapterTopGenerateAction(params: {
  hasExistingContent: boolean;
  revisionInstruction: string;
}): ChapterTopGenerateAction {
  if (!params.hasExistingContent) return 'generate_fresh';
  if (params.revisionInstruction.trim().length > 0) return 'rewrite_with_instruction';
  return 'confirm_overwrite_fresh';
}

export interface PreviewPageSegment {
  page: number | null;
  text: string;
}

const PREVIEW_PAGE_HEADER_LINE_RE = /^(?:─+\s*第\s*(\d+)\s*页\s*─+|\[\[P:(\d+)\]\])\s*$/;

/**
 * 将后端文档预览文本按 `─── 第 N 页 ───` / `[[P:N]]` 切分为结构化页块，
 * 供弹窗渲染真实页锚点 DOM 并精准滚动定位（无页标时保留为单个整体文本块）。
 */
export function splitPreviewContentIntoPages(content: string): PreviewPageSegment[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/);
  const segments: PreviewPageSegment[] = [];
  let currentPage: number | null = null;
  let buf: string[] = [];
  let foundAnyMarker = false;

  const flush = () => {
    const joined = buf.join('\n').replace(/^\n+|\n+$/g, '');
    if (currentPage !== null || joined) {
      segments.push({ page: currentPage, text: joined });
    }
    buf = [];
  };

  for (const line of lines) {
    const m = PREVIEW_PAGE_HEADER_LINE_RE.exec(line.trim());
    if (m) {
      if (foundAnyMarker || buf.some((l) => l.trim().length > 0)) {
        flush();
      } else {
        buf = [];
      }
      foundAnyMarker = true;
      currentPage = Number(m[1] || m[2]);
    } else {
      buf.push(line);
    }
  }
  flush();

  if (!foundAnyMarker) {
    return [{ page: null, text: content }];
  }
  return segments;
}

export function findPageMarkerLineIndex(content: string, page?: number | null): number {
  const pageNo = toPositiveInt(page);
  if (!pageNo || !content) return -1;
  const patterns = [
    new RegExp(`─+\\s*第\\s*${pageNo}\\s*页\\s*─+`),
    new RegExp(`\\[\\[P:${pageNo}\\]\\]`),
    new RegExp(`第\\s*${pageNo}\\s*页`),
  ];
  for (const re of patterns) {
    const idx = content.search(re);
    if (idx >= 0) return idx;
  }
  return -1;
}

export type ScoreCoverageRateTone = 'success' | 'warning' | 'danger';
export type ScoreCoverageStatusBadgeLabel = '全部覆盖' | '待补齐' | '漏分风险';

export interface ScoreCoverageViewMetrics {
  coveredScore: number;
  totalScore: number;
  hasScores: boolean;
  missingScore: number;
  coveredItemsCount: number;
  uncoveredItemsCount: number;
  totalItemsCount: number;
  coverageRateNum: number;
  rateTone: ScoreCoverageRateTone;
  statusBadgeLabel: ScoreCoverageStatusBadgeLabel;
}

function toFiniteNonNegativeNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/[分%]$/, '').trim();
    if (!cleaned) return 0;
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return 0;
}

/**
 * 计算目录页「评分项漏项核对」展示指标：
 * - 无小项分值（totalScore <= 0）时隐藏 `0 / 0 分` 展示，且在旧数据结构返回 0% 时按项数占比兜底，
 *   确保“已覆盖 28/31 项”不会误显示 0%；
 * - 只要仍存在未覆盖项，状态徽标最多为 `warning / 待补齐`，仅全部覆盖时显示 `success / 全部覆盖`。
 */
export function computeScoreCoverageViewMetrics(
  cData: Record<string, unknown>,
  coveredRowsCount: number = 0,
  uncoveredRowsCount: number = 0,
): ScoreCoverageViewMetrics {
  const coveredScore = toFiniteNonNegativeNumber(cData.covered_score);
  const totalScore = toFiniteNonNegativeNumber(cData.total_score);
  const hasScores = Boolean(cData.has_scores ?? totalScore > 0);
  const missingScore = hasScores ? Math.max(0, Number((totalScore - coveredScore).toFixed(1))) : 0;

  const safeCoveredRows =
    Number.isFinite(coveredRowsCount) && coveredRowsCount > 0 ? Math.floor(coveredRowsCount) : 0;
  const safeUncoveredRows =
    Number.isFinite(uncoveredRowsCount) && uncoveredRowsCount > 0 ? Math.floor(uncoveredRowsCount) : 0;

  const coveredItemsCount = safeCoveredRows || (toNonNegativeInt(cData.covered_items) ?? 0);
  const uncoveredItemsCount = safeUncoveredRows || (toNonNegativeInt(cData.uncovered_items) ?? 0);
  const parsedTotalRows = safeCoveredRows + safeUncoveredRows;
  const totalItemsCount =
    parsedTotalRows > 0
      ? Math.max(parsedTotalRows, coveredItemsCount + uncoveredItemsCount)
      : (toNonNegativeInt(cData.total_items) ?? coveredItemsCount + uncoveredItemsCount);

  const rawRateText =
    cData.coverage_rate !== undefined && cData.coverage_rate !== null
      ? String(cData.coverage_rate).trim().replace(/%$/, '').trim()
      : '';
  const parsedRawRate = rawRateText === '' ? Number.NaN : Number(rawRateText);
  const hasValidRawRate = Number.isFinite(parsedRawRate);
  const rawRate = hasValidRawRate ? Math.max(0, Math.min(100, parsedRawRate)) : 0;

  let coverageRateNum: number;
  if (hasScores) {
    coverageRateNum = hasValidRawRate
      ? rawRate
      : totalScore > 0
        ? Math.round((coveredScore / totalScore) * 1000) / 10
        : 0;
  } else if (totalScore <= 0 && coveredItemsCount > 0 && rawRate === 0 && totalItemsCount > 0) {
    coverageRateNum = Math.round((coveredItemsCount / totalItemsCount) * 1000) / 10;
  } else {
    coverageRateNum = rawRate;
  }

  const isAllUncovered = totalItemsCount > 0 && coveredItemsCount === 0 && coveredScore <= 0;
  let rateTone: ScoreCoverageRateTone;
  let statusBadgeLabel: ScoreCoverageStatusBadgeLabel;
  if (totalItemsCount > 0 && uncoveredItemsCount === 0) {
    rateTone = 'success';
    statusBadgeLabel = '全部覆盖';
  } else if (uncoveredItemsCount > 0 && !isAllUncovered && coverageRateNum >= 80) {
    rateTone = 'warning';
    statusBadgeLabel = '待补齐';
  } else {
    rateTone = 'danger';
    statusBadgeLabel = '漏分风险';
  }

  return {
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
  };
}

/** 格式化评分对照表逐行分值；缺失、`'-'` 或数值 `<= 0` 时返回 `null`（UI 展示 `-` 而非 `0分` 徽标） */
export function formatCoverageRowScore(rawScore: unknown): string | null {
  if (rawScore === null || rawScore === undefined) return null;
  if (typeof rawScore !== 'number' && typeof rawScore !== 'string') return null;

  let num: number;
  if (typeof rawScore === 'number') {
    num = rawScore;
  } else {
    const cleaned = rawScore.trim().replace(/分$/, '').trim();
    if (!cleaned || cleaned === '-' || cleaned === '—') return null;
    num = Number(cleaned);
  }
  if (!Number.isFinite(num) || num <= 0) return null;
  const normalized = Math.round(num * 100) / 100;
  return `${normalized}分`;
}

/**
 * 计算标书目录结构的稳定签名（前序深度优先，根层 depth = 1，子层 depth + 1），
 * 忽略空标题，收集 `${depth}:${title.trim().toLowerCase()}` 并用 `'|'` 拼接返回。
 * 与后端 `_compute_outline_structure_signature` 保持完全一致。
 */
export function computeOutlineCoverageSignature(
  nodes: ReadonlyArray<{ title?: string; children?: unknown[] }>,
  depth = 1,
): string {
  if (!Array.isArray(nodes) || nodes.length === 0) return '';
  const parts: string[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const title = typeof node.title === 'string' ? node.title.trim().toLowerCase() : '';
    if (title) {
      parts.push(`${depth}:${title}`);
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      const childSig = computeOutlineCoverageSignature(
        node.children as ReadonlyArray<{ title?: string; children?: unknown[] }>,
        depth + 1,
      );
      if (childSig) {
        parts.push(childSig);
      }
    }
  }
  return parts.join('|');
}

/**
 * 判定已保存的评分项核对结果是否相对当前目录已过期：
 * - 若后端明确标记 `serverStaleFlag === true`，直接返回 `true`；
 * - 否则若 `savedCoverage.outline_fingerprint` 为非空字符串，对比其与当前目录结构签名是否不等。
 */
export function isSavedScoreCoverageStale(
  nodes: ReadonlyArray<{ title?: string; children?: unknown[] }>,
  savedCoverage: Record<string, unknown> | null | undefined,
  serverStaleFlag?: boolean,
): boolean {
  if (serverStaleFlag === true) return true;
  if (!savedCoverage || typeof savedCoverage !== 'object' || Array.isArray(savedCoverage)) {
    return false;
  }
  const directFp =
    typeof savedCoverage.outline_fingerprint === 'string'
      ? savedCoverage.outline_fingerprint.trim()
      : '';
  const nestedObj =
    savedCoverage.data && typeof savedCoverage.data === 'object' && !Array.isArray(savedCoverage.data)
      ? (savedCoverage.data as Record<string, unknown>)
      : null;
  const nestedFp =
    !directFp && nestedObj && typeof nestedObj.outline_fingerprint === 'string'
      ? nestedObj.outline_fingerprint.trim()
      : '';
  const fingerprint = directFp || nestedFp;
  if (!fingerprint) return false;
  return fingerprint !== computeOutlineCoverageSignature(nodes);
}

/**
 * 格式化后端返回的 `checked_at` ISO 时间：
 * - 同一天显示 `HH:mm`；
 * - 跨天显示 `MM-DD HH:mm`；
 * - 非法值返回 `null`。
 */
export function formatSavedCoverageTime(
  isoText: unknown,
  referenceDate: Date = new Date(),
): string | null {
  if (typeof isoText !== 'string') return null;
  const trimmed = isoText.trim();
  if (!trimmed || /^\d+$/.test(trimmed)) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;

  const ref =
    referenceDate instanceof Date && !Number.isNaN(referenceDate.getTime())
      ? referenceDate
      : new Date();
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const isSameDay =
    date.getFullYear() === ref.getFullYear() &&
    date.getMonth() === ref.getMonth() &&
    date.getDate() === ref.getDate();
  if (isSameDay) {
    return `${hh}:${mi}`;
  }
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}
