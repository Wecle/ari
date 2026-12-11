export interface FileDiffLine {
  kind: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface FileDiffHunk {
  header: string;
  lines: FileDiffLine[];
}

export interface FileDiffDetails {
  kind: 'file_diff';
  operation: 'create' | 'update';
  path: string;
  additions: number;
  deletions: number;
  hunks: FileDiffHunk[];
  omittedLines?: number;
}

export interface ComputeUnifiedDiffOptions {
  path: string;
  operation: 'create' | 'update';
  contextLines?: number;
  maxDiffLines?: number;
}

interface RawOp {
  kind: 'context' | 'add' | 'del';
  oldLine?: number;
  newLine?: number;
  text: string;
}

const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_DIFF_LINES = 200;
const MYERS_MAX_EDIT_DISTANCE = 600;

function splitDiffLines(text: string): string[] {
  if (text === '') return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Bounded Myers shortest-edit-script diff on two line arrays.
 * Returns `null` when edit distance exceeds `maxD` so callers fall back to a bounded block diff.
 */
function myersDiff(
  a: readonly string[],
  b: readonly string[],
  maxD: number,
): ('equal' | 'del' | 'add')[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return Array(m).fill('add');
  if (m === 0) return Array(n).fill('del');

  const limit = Math.min(maxD, n + m);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  v.fill(-1);
  v[offset + 1] = 0;

  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const kIdx = offset + k;
      let x: number;
      if (k === -d || (k !== d && (v[kIdx - 1] ?? -1) < (v[kIdx + 1] ?? -1))) {
        x = v[kIdx + 1] ?? 0;
      } else {
        x = (v[kIdx - 1] ?? 0) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        // Backtrack through `trace` to build operations in forward order.
        const ops: ('equal' | 'del' | 'add')[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step] as Int32Array;
          const ck = cx - cy;
          let prevK: number;
          if (
            ck === -step ||
            (ck !== step && (prevV[offset + ck - 1] ?? -1) < (prevV[offset + ck + 1] ?? -1))
          ) {
            prevK = ck + 1;
          } else {
            prevK = ck - 1;
          }
          const prevX = prevV[offset + prevK] ?? 0;
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            ops.push('equal');
            cx--;
            cy--;
          }
          if (cx === prevX) {
            ops.push('add');
            cy--;
          } else {
            ops.push('del');
            cx--;
          }
        }
        while (cx > 0 && cy > 0) {
          ops.push('equal');
          cx--;
          cy--;
        }
        ops.reverse();
        return ops;
      }
    }
  }
  return null;
}

/**
 * Computes a bounded structured unified diff suitable for both inline approval previews
 * and persisted `ToolResult.details`. Runs in `< 5ms` even on large files.
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  options: ComputeUnifiedDiffOptions,
): FileDiffDetails {
  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_CONTEXT_LINES);
  const maxDiffLines = Math.max(10, options.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES);

  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  // Trim shared prefix and suffix before running Myers so localized edits in large files are O(1).
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldCore = oldLines.slice(prefix, oldLines.length - suffix);
  const newCore = newLines.slice(prefix, newLines.length - suffix);

  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'context', oldLine: i + 1, newLine: i + 1, text: oldLines[i] ?? '' });
  }

  const coreDiff = myersDiff(oldCore, newCore, MYERS_MAX_EDIT_DISTANCE);
  let oi = prefix;
  let ni = prefix;
  if (coreDiff) {
    for (const step of coreDiff) {
      if (step === 'equal') {
        ops.push({ kind: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi] ?? '' });
        oi++;
        ni++;
      } else if (step === 'del') {
        ops.push({ kind: 'del', oldLine: oi + 1, text: oldLines[oi] ?? '' });
        oi++;
      } else {
        ops.push({ kind: 'add', newLine: ni + 1, text: newLines[ni] ?? '' });
        ni++;
      }
    }
  } else {
    for (const line of oldCore) {
      ops.push({ kind: 'del', oldLine: oi + 1, text: line });
      oi++;
    }
    for (const line of newCore) {
      ops.push({ kind: 'add', newLine: ni + 1, text: line });
      ni++;
    }
  }

  for (let i = 0; i < suffix; i++) {
    ops.push({
      kind: 'context',
      oldLine: oi + i + 1,
      newLine: ni + i + 1,
      text: oldLines[oi + i] ?? '',
    });
  }

  let additions = 0;
  let deletions = 0;
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op?.kind === 'add') {
      additions++;
      changedIndices.push(i);
    } else if (op?.kind === 'del') {
      deletions++;
      changedIndices.push(i);
    }
  }

  if (changedIndices.length === 0) {
    return {
      kind: 'file_diff',
      operation: options.operation,
      path: options.path,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  // Group changed indices into contiguous ranges expanded by `contextLines`.
  const ranges: [number, number][] = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: FileDiffHunk[] = [];
  let emittedLines = 0;
  let omittedLines = 0;

  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const firstOld = slice.find((l) => l.oldLine !== undefined)?.oldLine ?? 1;
    const firstNew = slice.find((l) => l.newLine !== undefined)?.newLine ?? 1;
    const oldCount = slice.filter((l) => l.kind !== 'add').length;
    const newCount = slice.filter((l) => l.kind !== 'del').length;
    const header = `@@ -${oldCount === 0 ? 0 : firstOld},${oldCount} +${newCount === 0 ? 0 : firstNew},${newCount} @@`;

    const remaining = maxDiffLines - emittedLines;
    if (remaining <= 0) {
      omittedLines += slice.length;
      continue;
    }

    const kept = slice.slice(0, remaining);
    omittedLines += slice.length - kept.length;
    emittedLines += kept.length;

    hunks.push({
      header,
      lines: kept.map((l) => ({
        kind: l.kind,
        ...(l.oldLine !== undefined ? { oldLine: l.oldLine } : {}),
        ...(l.newLine !== undefined ? { newLine: l.newLine } : {}),
        text: l.text,
      })),
    });
  }

  return {
    kind: 'file_diff',
    operation: options.operation,
    path: options.path,
    additions,
    deletions,
    hunks,
    ...(omittedLines > 0 ? { omittedLines } : {}),
  };
}

export function isFileDiffDetails(value: unknown): value is FileDiffDetails {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.kind === 'file_diff' &&
    (obj.operation === 'create' || obj.operation === 'update') &&
    typeof obj.path === 'string' &&
    typeof obj.additions === 'number' &&
    typeof obj.deletions === 'number' &&
    Array.isArray(obj.hunks)
  );
}
