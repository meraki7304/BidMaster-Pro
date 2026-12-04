/**
 * C1 & C3 前端纯函数模块：
 * 1. 大纲树跨章节 / 跨层级移动、升级、降级、扁平化投影与拖拽落点判定（100% 保留节点及子树稳定 id）；
 * 2. 小章节 Markdown 确定性切分与无损回拼引擎（与后端 services/generate/subsection_ops.py 保持一致）。
 */

export const MAX_OUTLINE_LEVEL = 4;

export interface OutlineTreeNode {
  id: string;
  title: string;
  level: number;
  children?: OutlineTreeNode[];
}

export type OutlineMovePosition = 'before' | 'after' | 'inside';

export interface FlatOutlineItem<T extends OutlineTreeNode = OutlineTreeNode> {
  id: string;
  node: T;
  parentId: string | null;
  /** 0-based nesting depth (0 = level 1 chapter, 1 = level 2 section, 2 = level 3 subsection, 3 = level 4 detail) */
  depth: number;
  /** 1-based outline level (1..4) */
  level: number;
  siblingIndex: number;
  siblingCount: number;
  hasChildren: boolean;
  ancestorIds: string[];
}

export interface OutlineNodeLocation<T extends OutlineTreeNode = OutlineTreeNode> {
  node: T;
  parentId: string | null;
  parentNode: T | null;
  siblings: T[];
  index: number;
  /** 1-based depth in tree */
  depth: number;
}

export interface OutlineDropIntent {
  targetId: string;
  position: OutlineMovePosition;
}

/** 计算以 node 为根的子树最大深度（叶子=1，含子节=2，含孙节=3）。 */
export function getSubtreeMaxDepth(node: OutlineTreeNode): number {
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) return 1;
  let maxChild = 0;
  for (const child of children) {
    const d = getSubtreeMaxDepth(child);
    if (d > maxChild) maxChild = d;
  }
  return 1 + maxChild;
}

/** 递归修正节点及其全部子孙的 level（严格保留 id 及所有元数据属性）。 */
export function normalizeSubtreeLevels<T extends OutlineTreeNode>(
  node: T,
  baseLevel: number,
  maxLevel: number = MAX_OUTLINE_LEVEL,
): T {
  const clamped = Math.max(1, Math.min(maxLevel, baseLevel));
  const rawChildren = Array.isArray(node.children) ? (node.children as T[]) : [];
  const nextChildren = rawChildren.map((child) =>
    normalizeSubtreeLevels(child, clamped + 1, maxLevel),
  );
  return {
    ...node,
    level: clamped,
    children: nextChildren,
  };
}

/** 递归查找节点在树中的位置（父节点、同级数组、索引、1-based 深度）。 */
export function findNodeLocation<T extends OutlineTreeNode>(
  nodes: T[],
  nodeId: string,
  parentNode: T | null = null,
  depth: number = 1,
): OutlineNodeLocation<T> | null {
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    if (n.id === nodeId) {
      return {
        node: n,
        parentId: parentNode ? parentNode.id : null,
        parentNode,
        siblings: nodes,
        index: i,
        depth,
      };
    }
    if (Array.isArray(n.children) && n.children.length > 0) {
      const found = findNodeLocation(n.children as T[], nodeId, n, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** 判断 candidateId 是否位于 ancestorId 的子树内部（含自身）。 */
export function isNodeInSubtree(
  nodes: OutlineTreeNode[],
  ancestorId: string,
  candidateId: string,
): boolean {
  if (!ancestorId || !candidateId) return false;
  if (ancestorId === candidateId) return true;
  const loc = findNodeLocation(nodes, ancestorId);
  if (!loc) return false;
  const walk = (list: OutlineTreeNode[] | undefined): boolean => {
    if (!Array.isArray(list)) return false;
    for (const item of list) {
      if (item.id === candidateId) return true;
      if (walk(item.children)) return true;
    }
    return false;
  };
  return walk(loc.node.children);
}

/** 将大纲树按先序扁平化为可见投影列表（支持按 collapsedIds 跳过折叠子树，或隐藏正在拖拽节点的子孙）。 */
export function flattenOutlineTree<T extends OutlineTreeNode>(
  nodes: T[],
  collapsedIds?: Record<string, boolean>,
  excludeDescendantsOfId?: string | null,
): FlatOutlineItem<T>[] {
  const result: FlatOutlineItem<T>[] = [];
  const walk = (list: T[], parentId: string | null, depth: number, ancestors: string[]) => {
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i];
      const children = Array.isArray(node.children) ? (node.children as T[]) : [];
      const hasChildren = children.length > 0;
      result.push({
        id: node.id,
        node,
        parentId,
        depth,
        level: depth + 1,
        siblingIndex: i,
        siblingCount: list.length,
        hasChildren,
        ancestorIds: ancestors,
      });
      const skipChildren =
        !hasChildren ||
        Boolean(collapsedIds && collapsedIds[node.id]) ||
        (Boolean(excludeDescendantsOfId) && node.id === excludeDescendantsOfId);
      if (!skipChildren) {
        walk(children, node.id, depth + 1, [...ancestors, node.id]);
      }
    }
  };
  walk(nodes, null, 0, []);
  return result;
}

function removeNodeFromTree<T extends OutlineTreeNode>(
  nodes: T[],
  nodeId: string,
): { tree: T[]; removed: T | null } {
  let removed: T | null = null;
  const next: T[] = [];
  for (const node of nodes) {
    if (node.id === nodeId) {
      removed = node;
      continue;
    }
    const children = Array.isArray(node.children) ? (node.children as T[]) : [];
    if (children.length > 0) {
      const sub = removeNodeFromTree(children, nodeId);
      if (sub.removed) {
        removed = sub.removed;
        next.push({ ...node, children: sub.tree });
        continue;
      }
    }
    next.push(node);
  }
  return { tree: next, removed };
}

function insertNodeRelativeToTarget<T extends OutlineTreeNode>(
  nodes: T[],
  targetId: string,
  nodeToInsert: T,
  position: OutlineMovePosition,
): { tree: T[]; inserted: boolean } {
  let inserted = false;
  const next: T[] = [];
  for (const node of nodes) {
    if (node.id === targetId) {
      inserted = true;
      if (position === 'before') {
        next.push(nodeToInsert, node);
      } else if (position === 'after') {
        next.push(node, nodeToInsert);
      } else {
        const existingChildren = Array.isArray(node.children) ? (node.children as T[]) : [];
        next.push({
          ...node,
          children: [...existingChildren, nodeToInsert],
        });
      }
      continue;
    }
    const children = Array.isArray(node.children) ? (node.children as T[]) : [];
    if (!inserted && children.length > 0) {
      const sub = insertNodeRelativeToTarget(children, targetId, nodeToInsert, position);
      if (sub.inserted) {
        inserted = true;
        next.push({ ...node, children: sub.tree });
        continue;
      }
    }
    next.push(node);
  }
  return { tree: next, inserted };
}

/** 校验将 activeId 移动到 targetId 的指定位置是否合法（防自环、防超最大层级）。 */
export function canMoveOutlineNode(
  nodes: OutlineTreeNode[],
  activeId: string,
  targetId: string,
  position: OutlineMovePosition,
  maxLevel: number = MAX_OUTLINE_LEVEL,
): boolean {
  if (!activeId || !targetId || activeId === targetId) return false;
  if (isNodeInSubtree(nodes, activeId, targetId)) return false;
  const activeLoc = findNodeLocation(nodes, activeId);
  const targetLoc = findNodeLocation(nodes, targetId);
  if (!activeLoc || !targetLoc) return false;
  const targetBaseLevel = position === 'inside' ? targetLoc.depth + 1 : targetLoc.depth;
  const subtreeHeight = getSubtreeMaxDepth(activeLoc.node);
  return targetBaseLevel >= 1 && targetBaseLevel + subtreeHeight - 1 <= maxLevel;
}

/**
 * 跨章节 / 跨层级移动任意大纲节点到目标节点的上方、下方或作为子节。
 * 100% 保留被移动节点及其全部子孙的稳定 id，自动修正子树 level 深度（限制在 1..maxLevel）。
 */
export function moveOutlineNode<T extends OutlineTreeNode>(
  nodes: T[],
  activeId: string,
  targetId: string,
  position: OutlineMovePosition,
  maxLevel: number = MAX_OUTLINE_LEVEL,
): T[] | null {
  if (!canMoveOutlineNode(nodes, activeId, targetId, position, maxLevel)) {
    return null;
  }
  const targetLocBefore = findNodeLocation(nodes, targetId);
  if (!targetLocBefore) return null;
  const targetBaseLevel = position === 'inside' ? targetLocBefore.depth + 1 : targetLocBefore.depth;

  const { tree: withoutActive, removed } = removeNodeFromTree(nodes, activeId);
  if (!removed) return null;

  const normalizedMoved = normalizeSubtreeLevels(removed, targetBaseLevel, maxLevel);
  const { tree: finalTree, inserted } = insertNodeRelativeToTarget(
    withoutActive,
    targetId,
    normalizedMoved,
    position,
  );
  return inserted ? finalTree : null;
}

/** 判断节点是否允许升级（level > 1 即存在父节点时可升级一级）。 */
export function canPromoteOutlineNode(nodes: OutlineTreeNode[], nodeId: string): boolean {
  const loc = findNodeLocation(nodes, nodeId);
  return Boolean(loc && loc.parentId !== null);
}

/** 升级节点：将子节提升一层并紧接在原父节点之后（完整保留节点及子树 id）。 */
export function promoteOutlineNode<T extends OutlineTreeNode>(
  nodes: T[],
  nodeId: string,
  maxLevel: number = MAX_OUTLINE_LEVEL,
): T[] | null {
  const loc = findNodeLocation(nodes, nodeId);
  if (!loc || !loc.parentId) return null;
  return moveOutlineNode(nodes, nodeId, loc.parentId, 'after', maxLevel);
}

/** 判断节点是否允许降级（前面有同级兄弟且降级后子树深度不超过 maxLevel）。 */
export function canDemoteOutlineNode(
  nodes: OutlineTreeNode[],
  nodeId: string,
  maxLevel: number = MAX_OUTLINE_LEVEL,
): boolean {
  const loc = findNodeLocation(nodes, nodeId);
  if (!loc || loc.index <= 0) return false;
  const prevSibling = loc.siblings[loc.index - 1];
  if (!prevSibling) return false;
  return canMoveOutlineNode(nodes, nodeId, prevSibling.id, 'inside', maxLevel);
}

/** 降级节点：成为前一个同级兄弟节点的最后一个子节点（完整保留节点及子树 id）。 */
export function demoteOutlineNode<T extends OutlineTreeNode>(
  nodes: T[],
  nodeId: string,
  maxLevel: number = MAX_OUTLINE_LEVEL,
): T[] | null {
  const loc = findNodeLocation(nodes, nodeId);
  if (!loc || loc.index <= 0) return null;
  const prevSibling = loc.siblings[loc.index - 1];
  if (!prevSibling) return null;
  return moveOutlineNode(nodes, nodeId, prevSibling.id, 'inside', maxLevel);
}

/**
 * 根据拖拽过程中鼠标/元素相对目标行的垂直比例和水平位移计算落点意图（上方 / 下方 / 作为子节）。
 */
export function resolveDragDropIntent(
  nodes: OutlineTreeNode[],
  activeId: string,
  overId: string,
  options: {
    deltaX?: number;
    pointerYRatio?: number | null;
    activeFlatIndex?: number;
    overFlatIndex?: number;
    maxLevel?: number;
  } = {},
): OutlineDropIntent | null {
  const maxLevel = options.maxLevel ?? MAX_OUTLINE_LEVEL;
  if (!activeId || !overId || activeId === overId) return null;
  if (isNodeInSubtree(nodes, activeId, overId)) return null;

  const canInside = canMoveOutlineNode(nodes, activeId, overId, 'inside', maxLevel);
  const canBefore = canMoveOutlineNode(nodes, activeId, overId, 'before', maxLevel);
  const canAfter = canMoveOutlineNode(nodes, activeId, overId, 'after', maxLevel);

  const deltaX = options.deltaX ?? 0;
  // 明显向右缩进拖放时，优先作为目标节点的子节
  if (deltaX >= 28 && canInside) {
    return { targetId: overId, position: 'inside' };
  }

  const ratio = options.pointerYRatio;
  if (typeof ratio === 'number' && !Number.isNaN(ratio)) {
    if (ratio < 0.28 && canBefore) {
      return { targetId: overId, position: 'before' };
    }
    if (ratio > 0.72 && canAfter) {
      return { targetId: overId, position: 'after' };
    }
    if (canInside && ratio >= 0.28 && ratio <= 0.72) {
      return { targetId: overId, position: 'inside' };
    }
    if (ratio < 0.5 && canBefore) return { targetId: overId, position: 'before' };
    if (canAfter) return { targetId: overId, position: 'after' };
  }

  const activeIdx = options.activeFlatIndex ?? -1;
  const overIdx = options.overFlatIndex ?? -1;
  if (activeIdx !== -1 && overIdx !== -1) {
    if (activeIdx < overIdx && canAfter) return { targetId: overId, position: 'after' };
    if (activeIdx > overIdx && canBefore) return { targetId: overId, position: 'before' };
  }
  if (canAfter) return { targetId: overId, position: 'after' };
  if (canBefore) return { targetId: overId, position: 'before' };
  if (canInside) return { targetId: overId, position: 'inside' };
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// C3：小章节 Markdown 确定性切分与无损回拼引擎（与后端 subsection_ops.py 同步一致）
// ─────────────────────────────────────────────────────────────────────────────

export interface SubsectionUnitDescriptor {
  index: number;
  sub_node_id: string;
  title: string;
  level: number;
  parent_id: string | null;
  parent_title: string | null;
  group_heading: string | null;
  ancestor_ids: string[];
  ancestor_titles: string[];
  ancestor_headings: string[];
  formatted_heading: string;
  sibling_index: number;
}

export interface ParsedSubsectionItem {
  sub_node_id: string;
  title: string;
  level: number;
  parent_id: string | null;
  parent_title: string | null;
  group_heading: string | null;
  ancestor_ids: string[];
  ancestor_titles: string[];
  heading_line: string;
  formatted_heading: string;
  content: string;
  start_offset: number | null;
  end_offset: number | null;
  word_count: number;
  has_content: boolean;
  matched: boolean;
}

export interface GroupBoundaryInfo {
  heading_line: string;
  start_offset: number;
  end_offset: number;
  level?: number;
}

export interface ParsedChapterSubsectionsResult {
  preamble: string;
  subsections: ParsedSubsectionItem[];
  groupBoundaries: Record<string, GroupBoundaryInfo>;
}

export interface ChapterSubtreeSelectorItem {
  id: string;
  title: string;
  /** 1-based outline level inside chapter: 2 (二级节), 3 (三级小节), 4 (四级细项) ... */
  depth: number;
  isGroup: boolean;
  parentId: string | null;
  ancestorIds: string[];
  /** 该节点覆盖的所有叶子 sub_node_id */
  leafIds: string[];
  hasContent: boolean;
  allWritten: boolean;
  writtenLeafCount: number;
  totalLeafCount: number;
  wordCount: number;
}

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const ALREADY_NUMBERED_HEADING_RE =
  /^(?:第[一二三四五六七八九十百零\d]+[章节部分篇条]|[一二三四五六七八九十百零]+[、.．]|[（(][一二三四五六七八九十百零\d]+[）)]|\d+(?:\.\d+)+\s*[、.．)\s]?|\d+\s*[、.．)\s]|(?:附件|格式|附表|表|图)\s*[一二三四五六七八九十百零\d]+)/;
const HEADING_PREFIX_STRIP_RE =
  /^(?:第[一二三四五六七八九十百零\d]+[章节部分篇条]\s*|[一二三四五六七八九十百零]+[、.．]\s*|[（(][一二三四五六七八九十百零\d]+[）)]\s*|\d+(?:\.\d+)*\s*[、.．)]?\s*)/;
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_RE = /^\s*(?:```|~~~)/;
const BOLD_STANDALONE_RE = /^\*\*(.+?)\*\*\s*$/;
const STRUCTURED_HEADING_RE =
  /^(?:#{1,6}\s+\S|[一二三四五六七八九十百零]+[、.．]\s*\S|[（(][一二三四五六七八九十百零\d]+[）)]\s*\S|\d+(?:\.\d+)+[、.．\s]+\S|\d+[、.．]\s*\S|(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+)(?:[\s:：、.．\-—]|$)|第[一二三四五六七八九十百零\d]+[节条篇部分]\s*\S)/;
const NUM_PREFIX_RE = /^\s*(?:#{1,6}\s*)?\*{0,2}\s*(\d+(?:\.\d+)*)(?=[、.．\s)）]|$)/;
const CN_PREFIX_RE =
  /^\s*(?:#{1,6}\s*)?\*{0,2}\s*(?:([一二三四五六七八九十百零]+)[、.．]|[（(]([一二三四五六七八九十百零\d]+)[）)])/;
const ATTACH_PREFIX_RE =
  /^\s*(?:#{1,6}\s*)?\*{0,2}\s*((?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+))/;

function intToCn(num: number): string {
  if (num <= 0) return String(num);
  if (num < 10) return CN_DIGITS[num];
  if (num === 10) return '十';
  if (num < 20) return `十${CN_DIGITS[num - 10]}`;
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    return `${CN_DIGITS[tens]}十${ones > 0 ? CN_DIGITS[ones] : ''}`;
  }
  return String(num);
}

export function formatSubsectionHeading(title: string, index: number, depth: number = 2): string {
  const clean = (title || '').trim().replace(/^#+\s*/, '').trim() || `小节${index + 1}`;
  if (ALREADY_NUMBERED_HEADING_RE.test(clean)) return clean;
  if (depth <= 2) {
    return `${intToCn(index + 1)}、${clean}`;
  }
  if (depth === 3) {
    return `（${intToCn(index + 1)}）${clean}`;
  }
  return `${index + 1}. ${clean}`;
}

function normHeadingCmp(text: string): string {
  const s = (text || '')
    .trim()
    .replace(/^[#*\s]+/, '')
    .replace(/[*#:：\s]+$/, '');
  const stripped = s.replace(HEADING_PREFIX_STRIP_RE, '').trim();
  return (stripped || s).replace(/[\s:：、.．\-—()（）【】[\]]+/g, '').toLowerCase();
}

function stripHeadingDecorations(line: string): string {
  let s = (line || '').trim();
  const mAtx = ATX_HEADING_RE.exec(s);
  if (mAtx) s = mAtx[2].trim();
  const mBold = BOLD_STANDALONE_RE.exec(s);
  if (mBold) s = mBold[1].trim();
  return s.replace(/[:：\s]+$/, '').trim();
}

function extractOrderToken(text: string): [string, string] | null {
  const s = (text || '').trim();
  const mAtt = ATTACH_PREFIX_RE.exec(s);
  if (mAtt) return ['attach', mAtt[1].replace(/\s+/g, '')];
  const mNum = NUM_PREFIX_RE.exec(s);
  if (mNum) return ['num', mNum[1]];
  const mCn = CN_PREFIX_RE.exec(s);
  if (mCn) return ['cn', mCn[1] || mCn[2] || ''];
  return null;
}

function extractAtxHashes(headingLine: string): string {
  const m = ATX_HEADING_RE.exec((headingLine || '').trim());
  return m ? m[1] : '';
}

function stripDuplicateHeadingLine(
  body: string,
  rawTitle: string,
  formattedHeading: string,
  chapterTitle: string = '',
): string {
  if (!body) return '';
  const lines = body.split(/\r?\n/);
  let start = 0;
  while (start < lines.length && !lines[start].trim()) start += 1;
  if (start >= lines.length) return '';

  const first = lines[start].trim();
  const firstClean = first.replace(/^[#*\s]+/, '').replace(/[*#\s]+$/, '').trim();
  const candidates = [rawTitle, formattedHeading, chapterTitle].filter(Boolean);
  if (chapterTitle && rawTitle) {
    candidates.push(`${chapterTitle} - ${rawTitle}`, `${chapterTitle}-${rawTitle}`);
  }
  const firstNorm = normHeadingCmp(firstClean);
  let isDup = false;
  for (const cand of candidates) {
    const cClean = cand.replace(/^[#*\s]+/, '').replace(/[*#\s]+$/, '').trim();
    if (firstClean === cClean) {
      isDup = true;
      break;
    }
    const cNorm = normHeadingCmp(cClean);
    if (firstNorm && cNorm && firstNorm === cNorm && firstClean.length <= cClean.length + 12) {
      isDup = true;
      break;
    }
  }
  return (isDup ? lines.slice(start + 1) : lines.slice(start)).join('\n').trim();
}

/** 递归提取一级大章对应的有序叶子小节列表（完整支持二级 / 三级 / 四级及更深层级）。 */
export function collectSubsectionUnits(
  outlineNode: OutlineTreeNode | null | undefined,
): SubsectionUnitDescriptor[] {
  if (!outlineNode || !Array.isArray(outlineNode.children) || outlineNode.children.length === 0) {
    return [];
  }
  const units: SubsectionUnitDescriptor[] = [];

  const walk = (
    list: OutlineTreeNode[],
    depth: number,
    ancestors: Array<{ id: string; title: string; heading: string; level: number }>,
  ) => {
    list.forEach((child, idx) => {
      const parentPrefix = ancestors.length > 0 ? ancestors[ancestors.length - 1].id : 'sub';
      const fallbackId = `${parentPrefix}_${idx + 1}`;
      const nodeId = String(child.id || fallbackId).trim() || fallbackId;
      const fallbackTitle = depth === 2 ? `小节${idx + 1}` : `子项${idx + 1}`;
      const nodeTitle = String(child.title || fallbackTitle).trim() || fallbackTitle;
      const nodeHeading = formatSubsectionHeading(nodeTitle, idx, depth);
      const subChildren = Array.isArray(child.children) ? child.children : [];

      if (subChildren.length > 0) {
        walk(subChildren, depth + 1, [
          ...ancestors,
          { id: nodeId, title: nodeTitle, heading: nodeHeading, level: depth },
        ]);
      } else {
        const directParent = ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
        units.push({
          index: units.length,
          sub_node_id: nodeId,
          title: nodeTitle,
          level: depth,
          parent_id: directParent ? directParent.id : null,
          parent_title: directParent ? directParent.title : null,
          group_heading: directParent ? directParent.heading : null,
          ancestor_ids: ancestors.map((a) => a.id),
          ancestor_titles: ancestors.map((a) => a.title),
          ancestor_headings: ancestors.map((a) => a.heading),
          formatted_heading: nodeHeading,
          sibling_index: idx,
        });
      }
    });
  };

  walk(outlineNode.children, 2, []);
  return units;
}

interface ScannedLine {
  lineIndex: number;
  start: number;
  end: number;
  lineEnd: number;
  raw: string;
  inFence: boolean;
}

function scanLinesWithOffsets(text: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let inFence = false;
  let pos = 0;
  while (pos < text.length) {
    const nlIdx = text.indexOf('\n', pos);
    const end = nlIdx === -1 ? text.length : nlIdx + 1;
    let raw = nlIdx === -1 ? text.slice(pos) : text.slice(pos, nlIdx);
    if (raw.endsWith('\r')) raw = raw.slice(0, -1);
    const isFenceLine = FENCE_RE.test(raw);
    lines.push({
      lineIndex: lines.length,
      start: pos,
      end,
      lineEnd: pos + raw.length,
      raw,
      inFence: inFence || isFenceLine,
    });
    if (isFenceLine) inFence = !inFence;
    pos = end;
  }
  return lines;
}

function isHeadingCandidateLine(rawLine: string): boolean {
  const s = rawLine.trim();
  if (!s || s.length > 120) return false;
  if (s.startsWith('|') || s.startsWith('>')) return false;
  if (/^[-*+]\s+\S/.test(s) && !BOLD_STANDALONE_RE.test(s)) return false;
  if (STRUCTURED_HEADING_RE.test(s) || BOLD_STANDALONE_RE.test(s)) return true;
  if (s.length <= 60 && !/[。；;!！？?]$/.test(s)) return true;
  return false;
}

function scoreHeadingLineMatch(
  rawLine: string,
  targetTitle: string,
  formattedHeading: string,
): number {
  if (!isHeadingCandidateLine(rawLine)) return 0;
  const stripped = stripHeadingDecorations(rawLine);
  if (!stripped) return 0;
  const tRaw = stripHeadingDecorations(targetTitle);
  const tFmt = stripHeadingDecorations(formattedHeading);
  const isExplicit =
    ATX_HEADING_RE.test(rawLine.trim()) ||
    STRUCTURED_HEADING_RE.test(rawLine.trim()) ||
    BOLD_STANDALONE_RE.test(rawLine.trim());

  if (
    stripped.toLowerCase() === tRaw.toLowerCase() ||
    (tFmt && stripped.toLowerCase() === tFmt.toLowerCase())
  ) {
    return isExplicit ? 100 : 95;
  }

  const lineTok = extractOrderToken(rawLine);
  const titleTok = extractOrderToken(targetTitle) || extractOrderToken(formattedHeading);
  if (lineTok && titleTok && lineTok[0] === titleTok[0] && lineTok[1] !== titleTok[1]) {
    return 0;
  }

  const lineCore = normHeadingCmp(stripped);
  const titleCore = normHeadingCmp(tRaw) || normHeadingCmp(tFmt);
  if (!lineCore || !titleCore) return 0;

  if (lineCore === titleCore) {
    if (lineTok && titleTok && lineTok[0] === titleTok[0] && lineTok[1] === titleTok[1]) {
      return 98;
    }
    return isExplicit ? 90 : 80;
  }

  if (isExplicit && titleCore.length >= 4) {
    if (lineCore.includes(titleCore) && lineCore.length <= titleCore.length + 12) return 72;
    if (titleCore.includes(lineCore) && lineCore.length >= 4 && titleCore.length <= lineCore.length + 8) {
      return 68;
    }
  }
  return 0;
}

function trimSectionEndOffset(text: string, startOffset: number, rawEndOffset: number): number {
  let end = rawEndOffset;
  while (end > startOffset && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\r' || text[end - 1] === '\n')) {
    end -= 1;
  }
  return end;
}

function extractBodyAfterHeading(text: string, headingLineEnd: number, sectionEnd: number): string {
  if (sectionEnd <= headingLineEnd) return '';
  let rawAfter = text.slice(headingLineEnd, sectionEnd);
  if (rawAfter.startsWith('\r\n')) rawAfter = rawAfter.slice(2);
  else if (rawAfter.startsWith('\n')) rawAfter = rawAfter.slice(1);
  return rawAfter.replace(/^[\r\n]+|[\r\n]+$/g, '');
}

/** 将一级章 Markdown 正文按大纲小节顺序精确切片为前言 + 各二/三/四级小节偏移与内容。 */
export function parseChapterSubsections(
  chapterContent: string,
  outlineNode: OutlineTreeNode | null | undefined,
): ParsedChapterSubsectionsResult {
  const text = String(chapterContent || '');
  const units = collectSubsectionUnits(outlineNode);
  if (units.length === 0) {
    return { preamble: text, subsections: [], groupBoundaries: {} };
  }

  const lines = scanLinesWithOffsets(text);
  const candidateLines = lines.filter((ln) => !ln.inFence && isHeadingCandidateLine(ln.raw));

  const pairs: Array<{ sc: number; uIdx: number; lineIndex: number; ln: ScannedLine }> = [];
  units.forEach((unit, uIdx) => {
    for (const ln of candidateLines) {
      const sc = scoreHeadingLineMatch(ln.raw, unit.title, unit.formatted_heading);
      if (sc > 0) pairs.push({ sc, uIdx, lineIndex: ln.lineIndex, ln });
    }
  });
  pairs.sort((a, b) => b.sc - a.sc || a.uIdx - b.uIdx || a.lineIndex - b.lineIndex);

  const unitMatches = new Map<number, ScannedLine>();
  const usedLineIndices = new Set<number>();
  for (const p of pairs) {
    if (unitMatches.has(p.uIdx) || usedLineIndices.has(p.lineIndex)) continue;
    unitMatches.set(p.uIdx, p.ln);
    usedLineIndices.add(p.lineIndex);
  }

  // 收集所有中间分组祖先节点（二级、三级及更深中间层）
  const groupSpecs = new Map<string, { title: string; heading: string; level: number; order: number }>();
  for (const unit of units) {
    for (let i = 0; i < unit.ancestor_ids.length; i += 1) {
      const aid = unit.ancestor_ids[i];
      if (aid && !groupSpecs.has(aid)) {
        groupSpecs.set(aid, {
          title: unit.ancestor_titles[i] || '',
          heading: unit.ancestor_headings[i] || unit.ancestor_titles[i] || '',
          level: i + 2,
          order: groupSpecs.size,
        });
      }
    }
  }

  const groupPairs: Array<{ sc: number; order: number; pid: string; level: number; lineIndex: number; ln: ScannedLine }> = [];
  for (const [pid, gspec] of groupSpecs.entries()) {
    for (const ln of candidateLines) {
      if (usedLineIndices.has(ln.lineIndex)) continue;
      const sc = scoreHeadingLineMatch(ln.raw, gspec.title, gspec.heading);
      if (sc >= 72) {
        groupPairs.push({ sc, order: gspec.order, pid, level: gspec.level, lineIndex: ln.lineIndex, ln });
      }
    }
  }
  groupPairs.sort((a, b) => b.sc - a.sc || a.order - b.order || a.lineIndex - b.lineIndex);

  const groupMatches = new Map<string, { ln: ScannedLine; level: number }>();
  for (const gp of groupPairs) {
    if (groupMatches.has(gp.pid) || usedLineIndices.has(gp.lineIndex)) continue;
    groupMatches.set(gp.pid, { ln: gp.ln, level: gp.level });
    usedLineIndices.add(gp.lineIndex);
  }

  type Boundary =
    | { kind: 'unit'; unitIndex: number; start: number; lineEnd: number; raw: string }
    | { kind: 'group'; parentId: string; level: number; start: number; lineEnd: number; raw: string };

  const boundaries: Boundary[] = [];
  for (const [uIdx, ln] of unitMatches.entries()) {
    boundaries.push({ kind: 'unit', unitIndex: uIdx, start: ln.start, lineEnd: ln.lineEnd, raw: ln.raw });
  }
  for (const [pid, gm] of groupMatches.entries()) {
    boundaries.push({
      kind: 'group',
      parentId: pid,
      level: gm.level,
      start: gm.ln.start,
      lineEnd: gm.ln.lineEnd,
      raw: gm.ln.raw,
    });
  }
  boundaries.sort((a, b) => a.start - b.start);

  const unitSpans = new Map<
    number,
    { heading_line: string; start_offset: number; end_offset: number; content: string }
  >();
  const groupBoundaries: Record<string, GroupBoundaryInfo> = {};

  for (let i = 0; i < boundaries.length; i += 1) {
    const b = boundaries[i];
    const nextStart = i + 1 < boundaries.length ? boundaries[i + 1].start : text.length;
    const trimmedEnd = trimSectionEndOffset(text, b.start, nextStart);
    if (b.kind === 'unit') {
      const body = extractBodyAfterHeading(text, b.lineEnd, trimmedEnd);
      unitSpans.set(b.unitIndex, {
        heading_line: b.raw,
        start_offset: b.start,
        end_offset: Math.max(b.lineEnd, trimmedEnd),
        content: body,
      });
    } else {
      groupBoundaries[b.parentId] = {
        heading_line: b.raw,
        start_offset: b.start,
        end_offset: b.lineEnd,
        level: b.level,
      };
    }
  }

  const preamble = (boundaries.length > 0 ? text.slice(0, boundaries[0].start) : text).replace(
    /^[\r\n]+|[\r\n]+$/g,
    '',
  );

  const subsections: ParsedSubsectionItem[] = units.map((unit, uIdx) => {
    const span = unitSpans.get(uIdx);
    if (span) {
      const wc = span.content.trim().length;
      return {
        sub_node_id: unit.sub_node_id,
        title: unit.title,
        level: unit.level,
        parent_id: unit.parent_id,
        parent_title: unit.parent_title,
        group_heading: unit.group_heading,
        ancestor_ids: [...unit.ancestor_ids],
        ancestor_titles: [...unit.ancestor_titles],
        heading_line: span.heading_line,
        formatted_heading: unit.formatted_heading,
        content: span.content,
        start_offset: span.start_offset,
        end_offset: span.end_offset,
        word_count: wc,
        has_content: wc > 0,
        matched: true,
      };
    }
    return {
      sub_node_id: unit.sub_node_id,
      title: unit.title,
      level: unit.level,
      parent_id: unit.parent_id,
      parent_title: unit.parent_title,
      group_heading: unit.group_heading,
      ancestor_ids: [...unit.ancestor_ids],
      ancestor_titles: [...unit.ancestor_titles],
      heading_line: '',
      formatted_heading: unit.formatted_heading,
      content: '',
      start_offset: null,
      end_offset: null,
      word_count: 0,
      has_content: false,
      matched: false,
    };
  });

  return { preamble, subsections, groupBoundaries };
}

function inferHeadingLineForLevel(
  baseHeading: string,
  targetLevel: number,
  parsedSubsections: ParsedSubsectionItem[],
  groupBoundaries: Record<string, GroupBoundaryInfo>,
): string {
  const cleanHeading = (baseHeading || '').trim();
  if (!cleanHeading) return '';

  // 1) 同层级已有 ATX 标题
  for (const s of parsedSubsections) {
    if (s.matched && s.level === targetLevel) {
      const h = extractAtxHashes(s.heading_line);
      if (h) return `${h} ${cleanHeading}`;
    }
  }
  for (const gb of Object.values(groupBoundaries)) {
    if ((gb.level ?? 2) === targetLevel) {
      const h = extractAtxHashes(gb.heading_line);
      if (h) return `${h} ${cleanHeading}`;
    }
  }

  // 2) 任意已匹配 ATX 标题按相对层级差推算（L2 ## / L3 ### / L4 ####）
  for (const s of parsedSubsections) {
    if (s.matched) {
      const h = extractAtxHashes(s.heading_line);
      if (h) {
        const count = Math.max(2, Math.min(6, h.length + (targetLevel - s.level)));
        return `${'#'.repeat(count)} ${cleanHeading}`;
      }
    }
  }
  for (const gb of Object.values(groupBoundaries)) {
    const h = extractAtxHashes(gb.heading_line);
    if (h) {
      const gbLevel = gb.level ?? 2;
      const count = Math.max(2, Math.min(6, h.length + (targetLevel - gbLevel)));
      return `${'#'.repeat(count)} ${cleanHeading}`;
    }
  }

  // 3) 若文档已有非 ATX 纯文本匹配标题则沿用纯文本风格，否则按标准 Markdown 层级补齐 ## / ### / ####
  const hasAnyMatchedHeading =
    parsedSubsections.some((s) => s.matched) || Object.keys(groupBoundaries).length > 0;
  if (hasAnyMatchedHeading) {
    return cleanHeading;
  }
  const defaultHashes = '#'.repeat(Math.max(2, Math.min(6, targetLevel)));
  return `${defaultHashes} ${cleanHeading}`;
}

function inferHeadingLineForInsert(
  unit: SubsectionUnitDescriptor,
  parsedSubsections: ParsedSubsectionItem[],
  groupBoundaries: Record<string, GroupBoundaryInfo>,
  customHeadingLine: string = '',
): string {
  if (customHeadingLine.trim()) return customHeadingLine.trim();
  const baseHeading = (unit.formatted_heading || unit.title).trim();
  return inferHeadingLineForLevel(baseHeading, unit.level, parsedSubsections, groupBoundaries);
}

/**
 * 无损替换或按大纲顺序精准插入目标小节正文（完整支持二级 / 三级 / 四级小节与多级祖先标题去重补齐）。
 * 铁律：仅替换/插入目标小节 Markdown 块，同一大章下的前言与其他小节一字不改 100% 原样保留。
 */
export function replaceOrInsertSubsection(
  chapterContent: string,
  outlineNode: OutlineTreeNode | null | undefined,
  subNodeId: string,
  newSubsectionContent: string,
  options: { headingLine?: string; chapterTitle?: string } = {},
): { content: string; action: 'replaced' | 'inserted' | 'cleared' | 'noop'; heading_line: string } {
  const text = String(chapterContent || '');
  const units = collectSubsectionUnits(outlineNode);
  const targetIdx = units.findIndex((u) => u.sub_node_id === subNodeId);
  if (targetIdx === -1) {
    throw new Error(`未在大纲中找到小节: ${subNodeId}`);
  }
  const unit = units[targetIdx];
  const parsed = parseChapterSubsections(text, outlineNode);
  const targetSub = parsed.subsections[targetIdx];

  const cleanBody = stripDuplicateHeadingLine(
    String(newSubsectionContent || ''),
    unit.title,
    targetSub.heading_line || unit.formatted_heading,
    options.chapterTitle || '',
  ).replace(/^[\r\n]+|[\r\n]+$/g, '');

  if (targetSub.matched && targetSub.start_offset !== null && targetSub.end_offset !== null) {
    const before = text.slice(0, targetSub.start_offset);
    const after = text.slice(targetSub.end_offset);
    const effectiveHeading =
      (options.headingLine || '').trim() || targetSub.heading_line || unit.formatted_heading;
    if (cleanBody.trim()) {
      return {
        content: `${before}${effectiveHeading}\n${cleanBody}${after}`,
        action: 'replaced',
        heading_line: effectiveHeading,
      };
    }
    let merged = '';
    if (before.trim() && after.trim()) {
      merged = `${before.replace(/[\r\n]+$/, '')}\n\n${after.replace(/^[\r\n]+/, '')}`;
    } else if (before.trim()) {
      merged = before.replace(/[\r\n]+$/, '');
    } else if (after.trim()) {
      merged = after.replace(/^[\r\n]+/, '');
    }
    return { content: merged, action: 'cleared', heading_line: effectiveHeading };
  }

  if (!cleanBody.trim()) {
    return { content: text, action: 'noop', heading_line: '' };
  }

  const effectiveHeading = inferHeadingLineForInsert(
    unit,
    parsed.subsections,
    parsed.groupBoundaries,
    options.headingLine || '',
  );
  const blockParts: string[] = [];
  // 按祖先链从浅到深仅补齐正文中尚不存在的祖先组头（L2 ## / L3 ### ...），严禁重复输出已存在的父标题
  for (let i = 0; i < unit.ancestor_ids.length; i += 1) {
    const aid = unit.ancestor_ids[i];
    if (aid && !parsed.groupBoundaries[aid]) {
      const ancHeadingBase = unit.ancestor_headings[i] || unit.ancestor_titles[i] || '';
      const ancLine = inferHeadingLineForLevel(
        ancHeadingBase,
        i + 2,
        parsed.subsections,
        parsed.groupBoundaries,
      );
      if (ancLine) blockParts.push(ancLine);
    }
  }
  blockParts.push(`${effectiveHeading}\n${cleanBody}`);
  const newBlock = blockParts.join('\n\n');

  const unitAncSet = new Set(unit.ancestor_ids);
  let anchorOffset: number | null = null;
  for (let nxtIdx = targetIdx + 1; nxtIdx < parsed.subsections.length; nxtIdx += 1) {
    const nxt = parsed.subsections[nxtIdx];
    let cand: number | null = nxt.matched && nxt.start_offset !== null ? nxt.start_offset : null;
    for (const nxtAncId of nxt.ancestor_ids) {
      if (!unitAncSet.has(nxtAncId) && parsed.groupBoundaries[nxtAncId]) {
        const gbStart = parsed.groupBoundaries[nxtAncId].start_offset;
        cand = cand === null ? gbStart : Math.min(cand, gbStart);
      }
    }
    if (cand !== null) {
      anchorOffset = cand;
      break;
    }
  }

  let merged: string;
  if (anchorOffset !== null) {
    const before = text.slice(0, anchorOffset);
    const after = text.slice(anchorOffset);
    if (!before) {
      merged = `${newBlock}\n\n${after}`;
    } else if (before.endsWith('\n\n')) {
      merged = `${before}${newBlock}\n\n${after}`;
    } else if (before.endsWith('\n')) {
      merged = `${before}\n${newBlock}\n\n${after}`;
    } else {
      merged = `${before}\n\n${newBlock}\n\n${after}`;
    }
  } else if (!text.trim()) {
    merged = newBlock;
  } else if (text.endsWith('\n\n')) {
    merged = `${text}${newBlock}`;
  } else if (text.endsWith('\n')) {
    merged = `${text}\n${newBlock}`;
  } else {
    merged = `${text}\n\n${newBlock}`;
  }

  return { content: merged, action: 'inserted', heading_line: effectiveHeading };
}

export type ParsedSubsectionStatLike = {
  sub_node_id: string;
  title?: string;
  level?: number;
  parent_id?: string | null;
  parent_title?: string | null;
  ancestor_ids?: string[];
  ancestor_titles?: string[];
  word_count?: number;
  has_content?: boolean;
};

/**
 * 将当前大章下的全部二 / 三 / 四级节点（含中间分组父节点与叶子节点）整理为扁平先序树形选择列表，
 * 供正文右侧「按意见重写」面板按层级缩进展示与父组一键全选/取消其下全部叶子小节。
 */
export function buildChapterSubtreeSelectorItems(
  outlineNode: OutlineTreeNode | null | undefined,
  parsedSubsections: ReadonlyArray<ParsedSubsectionStatLike> = [],
): ChapterSubtreeSelectorItem[] {
  const subById = new Map<string, ParsedSubsectionStatLike>();
  for (const s of parsedSubsections) {
    if (s && s.sub_node_id) {
      subById.set(s.sub_node_id, s);
    }
  }

  if (outlineNode && Array.isArray(outlineNode.children) && outlineNode.children.length > 0) {
    const items: ChapterSubtreeSelectorItem[] = [];

    const walk = (
      list: OutlineTreeNode[],
      depth: number,
      ancestors: string[],
    ): { leafIds: string[]; writtenLeafCount: number; wordCount: number } => {
      const aggLeafIds: string[] = [];
      let aggWritten = 0;
      let aggWords = 0;

      list.forEach((child, idx) => {
        const parentPrefix = ancestors.length > 0 ? ancestors[ancestors.length - 1] : 'sub';
        const fallbackId = `${parentPrefix}_${idx + 1}`;
        const nodeId = String(child.id || fallbackId).trim() || fallbackId;
        const fallbackTitle = depth === 2 ? `小节${idx + 1}` : `子项${idx + 1}`;
        const nodeTitle = String(child.title || fallbackTitle).trim() || fallbackTitle;
        const subChildren = Array.isArray(child.children) ? child.children : [];
        const parentId = ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;

        if (subChildren.length > 0) {
          const itemIndex = items.length;
          // 占位以保持先序顺序，待子树汇总后回填 leafIds / wordCount
          items.push({
            id: nodeId,
            title: nodeTitle,
            depth,
            isGroup: true,
            parentId,
            ancestorIds: [...ancestors],
            leafIds: [],
            hasContent: false,
            allWritten: false,
            writtenLeafCount: 0,
            totalLeafCount: 0,
            wordCount: 0,
          });
          const subAgg = walk(subChildren, depth + 1, [...ancestors, nodeId]);
          items[itemIndex] = {
            ...items[itemIndex],
            leafIds: subAgg.leafIds,
            hasContent: subAgg.writtenLeafCount > 0,
            allWritten: subAgg.leafIds.length > 0 && subAgg.writtenLeafCount === subAgg.leafIds.length,
            writtenLeafCount: subAgg.writtenLeafCount,
            totalLeafCount: subAgg.leafIds.length,
            wordCount: subAgg.wordCount,
          };
          aggLeafIds.push(...subAgg.leafIds);
          aggWritten += subAgg.writtenLeafCount;
          aggWords += subAgg.wordCount;
        } else {
          const stat = subById.get(nodeId);
          const wc = Number(stat?.word_count || 0);
          const written = Boolean(stat?.has_content || wc > 0);
          items.push({
            id: nodeId,
            title: nodeTitle,
            depth,
            isGroup: false,
            parentId,
            ancestorIds: [...ancestors],
            leafIds: [nodeId],
            hasContent: written,
            allWritten: written,
            writtenLeafCount: written ? 1 : 0,
            totalLeafCount: 1,
            wordCount: wc,
          });
          aggLeafIds.push(nodeId);
          if (written) aggWritten += 1;
          aggWords += wc;
        }
      });

      return { leafIds: aggLeafIds, writtenLeafCount: aggWritten, wordCount: aggWords };
    };

    walk(outlineNode.children, 2, []);
    return items;
  }

  // 兜底：尚无大纲子树但后端已返回解析后的小节列表时，按 ancestor_ids / parent_id 重建分组层次
  if (parsedSubsections.length === 0) return [];
  const emittedGroups = new Map<string, ChapterSubtreeSelectorItem>();
  const fallbackItems: ChapterSubtreeSelectorItem[] = [];

  for (const sub of parsedSubsections) {
    if (!sub?.sub_node_id) continue;
    const ancIds =
      Array.isArray(sub.ancestor_ids) && sub.ancestor_ids.length > 0
        ? sub.ancestor_ids
        : sub.parent_id
          ? [sub.parent_id]
          : [];
    const ancTitles =
      Array.isArray(sub.ancestor_titles) && sub.ancestor_titles.length === ancIds.length
        ? sub.ancestor_titles
        : sub.parent_title
          ? [sub.parent_title]
          : ancIds.map(() => '');
    const wc = Number(sub.word_count || 0);
    const written = Boolean(sub.has_content || wc > 0);

    for (let i = 0; i < ancIds.length; i += 1) {
      const aid = ancIds[i];
      if (!aid) continue;
      let grp = emittedGroups.get(aid);
      if (!grp) {
        grp = {
          id: aid,
          title: ancTitles[i] || aid,
          depth: i + 2,
          isGroup: true,
          parentId: i > 0 ? ancIds[i - 1] : null,
          ancestorIds: ancIds.slice(0, i),
          leafIds: [],
          hasContent: false,
          allWritten: false,
          writtenLeafCount: 0,
          totalLeafCount: 0,
          wordCount: 0,
        };
        emittedGroups.set(aid, grp);
        fallbackItems.push(grp);
      }
      grp.leafIds.push(sub.sub_node_id);
      grp.totalLeafCount += 1;
      if (written) grp.writtenLeafCount += 1;
      grp.wordCount += wc;
      grp.hasContent = grp.writtenLeafCount > 0;
      grp.allWritten = grp.totalLeafCount > 0 && grp.writtenLeafCount === grp.totalLeafCount;
    }

    const leafDepth = Math.max(2, Number(sub.level || ancIds.length + 2));
    fallbackItems.push({
      id: sub.sub_node_id,
      title: sub.title || sub.sub_node_id,
      depth: leafDepth,
      isGroup: false,
      parentId: ancIds.length > 0 ? ancIds[ancIds.length - 1] : null,
      ancestorIds: [...ancIds],
      leafIds: [sub.sub_node_id],
      hasContent: written,
      allWritten: written,
      writtenLeafCount: written ? 1 : 0,
      totalLeafCount: 1,
      wordCount: wc,
    });
  }

  return fallbackItems;
}
