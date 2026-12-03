import type {
  DocumentStructureData,
  DocumentStructureFile,
  FormatSpecAttachment,
  FormatSpecData,
  InterpretDocumentItem,
  InterpretSectionItem,
  TenderSourceRef,
} from '../services/api';

export const PENDING_OUTLINE_FEEDBACK_STORAGE_KEY = 'bidmaster_pending_outline_scope_v1';

export interface PendingOutlineScopeIntent {
  projectId: string;
  instruction: string;
  createdAt: number;
}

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

export function buildScopeInstruction(params: {
  fileName?: string;
  pageStart?: number | null;
  pageEnd?: number | null;
  sectionTitle?: string;
  intent: 'outline_titles' | 'reference';
}): string {
  const fileName = params.fileName?.trim() || '';
  const start = toPositiveInt(params.pageStart);
  const end = toPositiveInt(params.pageEnd);
  const sectionTitle = params.sectionTitle?.trim() || '';

  let normalizedStart = start;
  let normalizedEnd = end;
  if (normalizedStart && normalizedEnd && normalizedStart > normalizedEnd) {
    [normalizedStart, normalizedEnd] = [normalizedEnd, normalizedStart];
  }

  let pagePhrase = '';
  if (normalizedStart && normalizedEnd) {
    pagePhrase =
      normalizedStart === normalizedEnd
        ? `第 ${normalizedStart} 页`
        : `第 ${normalizedStart} 页至第 ${normalizedEnd} 页`;
  } else if (normalizedStart) {
    pagePhrase = `第 ${normalizedStart} 页`;
  } else if (normalizedEnd) {
    pagePhrase = `第 ${normalizedEnd} 页`;
  }

  const filePhrase = fileName ? `《${fileName}》` : '';
  const targetPhrase = [filePhrase, pagePhrase, !pagePhrase && sectionTitle ? `「${sectionTitle}」` : '']
    .filter(Boolean)
    .join('');

  if (!targetPhrase) return '';

  if (params.intent === 'outline_titles') {
    return pagePhrase
      ? `请按${targetPhrase}的标题作为大纲`
      : `请按${targetPhrase}的章节标题作为大纲`;
  }
  return `参考${targetPhrase}`;
}

export function appendInstructionSnippet(existing: string, snippet: string): string {
  const trimmedSnippet = snippet.trim();
  if (!trimmedSnippet) return existing;
  const trimmedExisting = existing.trim();
  if (!trimmedExisting) return trimmedSnippet;
  if (trimmedExisting.includes(trimmedSnippet)) return trimmedExisting;
  return `${trimmedExisting}\n${trimmedSnippet}`;
}

export function savePendingOutlineScopeIntent(projectId: string, instruction: string): void {
  if (!projectId || !instruction.trim()) return;
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const payload: PendingOutlineScopeIntent = {
      projectId,
      instruction: instruction.trim(),
      createdAt: Date.now(),
    };
    window.sessionStorage.setItem(PENDING_OUTLINE_FEEDBACK_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 忽略受限环境下的 sessionStorage 异常
  }
}

export function consumePendingOutlineScopeIntent(projectId: string): string | null {
  if (!projectId) return null;
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    const raw = window.sessionStorage.getItem(PENDING_OUTLINE_FEEDBACK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingOutlineScopeIntent>;
    if (!parsed || parsed.projectId !== projectId || typeof parsed.instruction !== 'string') {
      return null;
    }
    window.sessionStorage.removeItem(PENDING_OUTLINE_FEEDBACK_STORAGE_KEY);
    const trimmed = parsed.instruction.trim();
    return trimmed || null;
  } catch {
    return null;
  }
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
