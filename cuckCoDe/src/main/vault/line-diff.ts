// LCS line diff -> ToolDiff hunks (pure), capped at ~200 emitted lines.
import type { DiffHunk, DiffLine, ToolDiff } from '../../shared/types';

export const DIFF_MAX_LINES = 200;
const CONTEXT = 3;
const LCS_CELL_LIMIT = 4_000_000;

interface Op {
  type: 'context' | 'add' | 'del';
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines[lines.length - 1] === '') lines.pop(); // trailing newline is not an extra line
  return lines;
}

/** Edit script between two line arrays (common prefix/suffix trimmed, LCS on the middle). */
function editScript(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'context', text: a[i], oldNo: i + 1, newNo: i + 1 });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  if (n * m > LCS_CELL_LIMIT) {
    // too big for an exact LCS: show the whole middle as replaced
    midA.forEach((t, i) => ops.push({ type: 'del', text: t, oldNo: start + i + 1, newNo: null }));
    midB.forEach((t, j) => ops.push({ type: 'add', text: t, oldNo: null, newNo: start + j + 1 }));
  } else if (n === 0 || m === 0) {
    midA.forEach((t, i) => ops.push({ type: 'del', text: t, oldNo: start + i + 1, newNo: null }));
    midB.forEach((t, j) => ops.push({ type: 'add', text: t, oldNo: null, newNo: start + j + 1 }));
  } else {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = midA[i] === midB[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'context', text: midA[i], oldNo: start + i + 1, newNo: start + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        ops.push({ type: 'del', text: midA[i], oldNo: start + i + 1, newNo: null });
        i++;
      } else {
        ops.push({ type: 'add', text: midB[j], oldNo: null, newNo: start + j + 1 });
        j++;
      }
    }
    for (; i < n; i++) ops.push({ type: 'del', text: midA[i], oldNo: start + i + 1, newNo: null });
    for (; j < m; j++) ops.push({ type: 'add', text: midB[j], oldNo: null, newNo: start + j + 1 });
  }
  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ type: 'context', text: a[endA + k], oldNo: endA + k + 1, newNo: endB + k + 1 });
  }
  return ops;
}

function prevNo(ops: Op[], before: number, key: 'oldNo' | 'newNo'): number {
  for (let k = before - 1; k >= 0; k--) {
    const v = ops[k][key];
    if (v !== null) return v;
  }
  return 0;
}

/** Unified-diff style hunks (3 lines of context) between `oldText` and `newText`, capped at `maxLines` emitted lines. */
export function lineDiff(oldText: string, newText: string, maxLines = DIFF_MAX_LINES): ToolDiff {
  const ops = editScript(splitLines(oldText), splitLines(newText));
  const added = ops.filter((o) => o.type === 'add').length;
  const deleted = ops.filter((o) => o.type === 'del').length;
  if (added === 0 && deleted === 0) return { hunks: [], added: 0, deleted: 0, truncated: false };

  // group changed ops with CONTEXT lines around them
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.type === 'context') return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(ops.length - 1, i + CONTEXT); k++) keep[k] = true;
  });
  const hunks: DiffHunk[] = [];
  let emitted = 0;
  let truncated = false;
  let i = 0;
  while (i < ops.length && !truncated) {
    if (!keep[i]) {
      i++;
      continue;
    }
    const lines: DiffLine[] = [];
    const firstIdx = i;
    let oldStart = 0;
    let newStart = 0;
    let oldLines = 0;
    let newLines = 0;
    for (; i < ops.length && keep[i]; i++) {
      if (emitted >= maxLines) {
        truncated = true;
        break;
      }
      const o = ops[i];
      lines.push({ type: o.type, oldNo: o.oldNo, newNo: o.newNo, text: o.text });
      if (o.type !== 'add') oldLines++;
      if (o.type !== 'del') newLines++;
      emitted++;
    }
    if (lines.length > 0) {
      oldStart = lines.find((l) => l.oldNo !== null)?.oldNo ?? prevNo(ops, firstIdx, 'oldNo');
      newStart = lines.find((l) => l.newNo !== null)?.newNo ?? prevNo(ops, firstIdx, 'newNo');
      hunks.push({ header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`, oldStart, oldLines, newStart, newLines, lines });
    }
  }
  return { hunks, added, deleted, truncated };
}
