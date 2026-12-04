export type ParagraphDiffKind = 'same' | 'removed' | 'added' | 'changed' | 'ellipsis';

export interface ParagraphDiffRow {
  kind: ParagraphDiffKind;
  left?: string;
  right?: string;
  omittedCount?: number;
}

export interface ParagraphDiffResult {
  rows: ParagraphDiffRow[];
  changedOnlyRows: ParagraphDiffRow[];
  changedCount: number;
  sameCount: number;
  originalChars: number;
  revisedChars: number;
  deltaChars: number;
}

type DiffOp =
  | { type: 'same'; left: string; right: string }
  | { type: 'removed'; left: string }
  | { type: 'added'; right: string };

const MAX_LCS_CELLS = 250_000;

function splitDiffUnits(text: string, byParagraph: boolean): string[] {
  const normalized = (text || '').replace(/\r\n/g, '\n');
  if (!normalized) return [];
  if (byParagraph) {
    return normalized
      .split(/\n{2,}/)
      .map((p) => p.trimEnd())
      .filter((p) => p.length > 0);
  }
  return normalized.split('\n');
}

function computeLcsOps(left: string[], right: string[]): DiffOp[] {
  // 先裁剪公共前缀与后缀，极大降低常见局部重写时的 DP 规模
  let prefix = 0;
  const minLen = Math.min(left.length, right.length);
  while (prefix < minLen && left[prefix] === right[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'same', left: left[i], right: right[i] });
  }

  const m = midLeft.length;
  const n = midRight.length;

  if (m === 0) {
    for (let j = 0; j < n; j += 1) {
      ops.push({ type: 'added', right: midRight[j] });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i += 1) {
      ops.push({ type: 'removed', left: midLeft[i] });
    }
  } else if (m * n <= MAX_LCS_CELLS) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midLeft[i] === midRight[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const rightVal = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= rightVal ? down : rightVal;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midLeft[i] === midRight[j]) {
        ops.push({ type: 'same', left: midLeft[i], right: midRight[j] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ type: 'removed', left: midLeft[i] });
        i += 1;
      } else {
        ops.push({ type: 'added', right: midRight[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'removed', left: midLeft[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'added', right: midRight[j] });
      j += 1;
    }
  } else {
    // 极长文本且中段仍超大时的线性回退：整块视为删除 + 新增，保证绝不卡顿
    for (let i = 0; i < m; i += 1) {
      ops.push({ type: 'removed', left: midLeft[i] });
    }
    for (let j = 0; j < n; j += 1) {
      ops.push({ type: 'added', right: midRight[j] });
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const lIdx = left.length - suffix + k;
    const rIdx = right.length - suffix + k;
    ops.push({ type: 'same', left: left[lIdx], right: right[rIdx] });
  }

  return ops;
}

function pairOperationsIntoRows(ops: DiffOp[]): ParagraphDiffRow[] {
  const rows: ParagraphDiffRow[] = [];
  let idx = 0;
  while (idx < ops.length) {
    const cur = ops[idx];
    if (cur.type === 'same') {
      rows.push({ kind: 'same', left: cur.left, right: cur.right });
      idx += 1;
      continue;
    }
    // 将紧邻的连续 removed 与 added 配对为左右并排 changed 行，便于逐段对照阅读
    const removedBatch: string[] = [];
    const addedBatch: string[] = [];
    while (idx < ops.length && ops[idx].type !== 'same') {
      const item = ops[idx];
      if (item.type === 'removed') {
        removedBatch.push(item.left);
      } else if (item.type === 'added') {
        addedBatch.push(item.right);
      }
      idx += 1;
    }
    const maxCount = Math.max(removedBatch.length, addedBatch.length);
    for (let k = 0; k < maxCount; k += 1) {
      const hasLeft = k < removedBatch.length;
      const hasRight = k < addedBatch.length;
      if (hasLeft && hasRight) {
        rows.push({ kind: 'changed', left: removedBatch[k], right: addedBatch[k] });
      } else if (hasLeft) {
        rows.push({ kind: 'removed', left: removedBatch[k] });
      } else {
        rows.push({ kind: 'added', right: addedBatch[k] });
      }
    }
  }
  return rows;
}

function buildChangedOnlyRows(rows: ParagraphDiffRow[], contextLines: number = 1): ParagraphDiffRow[] {
  const keep = new Array<boolean>(rows.length).fill(false);
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].kind !== 'same') {
      const start = Math.max(0, i - contextLines);
      const end = Math.min(rows.length - 1, i + contextLines);
      for (let j = start; j <= end; j += 1) {
        keep[j] = true;
      }
    }
  }

  const out: ParagraphDiffRow[] = [];
  let omitted = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (keep[i]) {
      if (omitted > 0) {
        out.push({ kind: 'ellipsis', omittedCount: omitted });
        omitted = 0;
      }
      out.push(rows[i]);
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    out.push({ kind: 'ellipsis', omittedCount: omitted });
  }
  return out;
}

/**
 * 计算原文与新稿的逐行/逐段并排对比结果，供正文重新生成与局部选区改写复用。
 * 自动裁剪公共前后缀并在超长文本时退化为按段落分块，避免主线程卡顿。
 */
export function buildParagraphDiff(original: string, revised: string): ParagraphDiffResult {
  const rawOriginal = original || '';
  const rawRevised = revised || '';
  const originalChars = rawOriginal.trim().length;
  const revisedChars = rawRevised.trim().length;

  let leftUnits = splitDiffUnits(rawOriginal, false);
  let rightUnits = splitDiffUnits(rawRevised, false);
  if (leftUnits.length * rightUnits.length > MAX_LCS_CELLS) {
    const leftParas = splitDiffUnits(rawOriginal, true);
    const rightParas = splitDiffUnits(rawRevised, true);
    if (leftParas.length > 0 && rightParas.length > 0) {
      leftUnits = leftParas;
      rightUnits = rightParas;
    }
  }

  const ops = computeLcsOps(leftUnits, rightUnits);
  const rows = pairOperationsIntoRows(ops);
  let changedCount = 0;
  let sameCount = 0;
  for (const row of rows) {
    if (row.kind === 'same') {
      sameCount += 1;
    } else if (row.kind !== 'ellipsis') {
      changedCount += 1;
    }
  }

  const changedOnlyRows = changedCount > 0 ? buildChangedOnlyRows(rows, 1) : [];

  return {
    rows,
    changedOnlyRows,
    changedCount,
    sameCount,
    originalChars,
    revisedChars,
    deltaChars: revisedChars - originalChars,
  };
}
