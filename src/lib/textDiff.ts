/**
 * A diff of two texts in the shape git's diffs arrive in, so the diff view can
 * show what is not in git — your unsaved edits against the file on disk.
 */

import { lineChanges, splitLines } from "./lineDiff.ts";
import type { DiffLine, GitDiff, GitHunk } from "./workspace.ts";

interface Span {
  /** Old lines `[aFrom, aTo)` became new lines `[bFrom, bTo)`. */
  aFrom: number;
  aTo: number;
  bFrom: number;
  bTo: number;
}

/** Line changes as spans of both texts. Between two spans the lines are the same. */
function spans(before: readonly string[], after: readonly string[]): Span[] {
  const out: Span[] = [];
  let a = 0;
  let b = 0;
  for (const change of lineChanges(before, after)) {
    a += change.from - b;
    out.push({ aFrom: a, aTo: a + change.removed, bFrom: change.from, bTo: change.to });
    a += change.removed;
    b = change.to;
  }
  return out;
}

/** "@@ -12,6 +12,8 @@": an empty side names the line before it, as git does. */
function header(aStart: number, aCount: number, bStart: number, bCount: number): string {
  const side = (start: number, count: number) => `${count ? start + 1 : start},${count}`;
  return `@@ -${side(aStart, aCount)} +${side(bStart, bCount)} @@`;
}

/**
 * `before` → `after` as hunks with `context` unchanged lines around each
 * change; changes closer than twice that share a hunk, the way git groups
 * them. Line endings don't count.
 */
export function textDiff(path: string, before: string, after: string, context: number): GitDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  const all = spans(a, b);
  const hunks: GitHunk[] = [];
  let index = 0;
  while (index < all.length) {
    // Gather every change whose context touches the previous one's.
    let last = index;
    while (last + 1 < all.length && all[last + 1]!.aFrom - all[last]!.aTo <= 2 * context) last += 1;
    const first = all[index]!;
    const end = all[last]!;
    const lead = Math.min(context, first.aFrom);
    const aStart = first.aFrom - lead;
    const bStart = first.bFrom - lead;
    const aEnd = Math.min(a.length, end.aTo + context);
    const lines: DiffLine[] = [];
    let ai = aStart;
    let bi = bStart;
    const same = (to: number) => {
      for (; ai < to; ai += 1, bi += 1) {
        lines.push({ kind: "ctx", text: a[ai]!, oldNo: ai + 1, newNo: bi + 1 });
      }
    };
    for (let at = index; at <= last; at += 1) {
      const span = all[at]!;
      same(span.aFrom);
      for (; ai < span.aTo; ai += 1) lines.push({ kind: "del", text: a[ai]!, oldNo: ai + 1, newNo: null });
      for (; bi < span.bTo; bi += 1) lines.push({ kind: "add", text: b[bi]!, oldNo: null, newNo: bi + 1 });
    }
    same(aEnd);
    const aCount = ai - aStart;
    const bCount = bi - bStart;
    hunks.push({
      header: header(aStart, aCount, bStart, bCount),
      oldStart: aCount ? aStart + 1 : aStart,
      oldLines: aCount,
      newStart: bCount ? bStart + 1 : bStart,
      newLines: bCount,
      lines,
    });
    index = last + 1;
  }
  return { path, binary: false, hunks };
}
