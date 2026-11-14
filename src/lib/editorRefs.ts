/** Open files and diffs, named the same way in the layout and in the editor's cache. */

import type { EditorRef } from "./types.ts";

export function fileTabId(rel: string): string {
  return `file:${rel}`;
}

export function diffTabId(
  rel: string,
  staged: boolean,
  rev?: string | null,
  base?: string | null,
): string {
  // A turn's diff: from its start checkpoint to its end, or to now.
  if (base) return `diff:turn:${base}..${rev ?? "now"}:${rel}`;
  if (rev) return `diff:rev:${rev}:${rel}`;
  return `diff:${staged ? "staged" : "work"}:${rel}`;
}

export function editorRefId(ref: EditorRef): string {
  return ref.kind === "diff"
    ? diffTabId(ref.rel, ref.staged, ref.rev, ref.base)
    : fileTabId(ref.rel);
}

/** A commit a diff can name: its full or abbreviated hash. */
export function isRev(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{4,64}$/i.test(value);
}

/**
 * Whether a saved tab that was a turn's diff can still be one. Without its
 * start checkpoint it would come back as another kind of diff — its end
 * checkpoint read as a commit (which shows everything uncommitted then), or
 * the working tree — so a tab whose checkpoints don't read back is dropped
 * instead. Any other tab is intact.
 */
export function turnDiffIntact(tab: { kind?: unknown; base?: unknown; rev?: unknown }): boolean {
  if (tab.kind !== "diff" || tab.base === undefined) return true;
  return isRev(tab.base) && (tab.rev === undefined || isRev(tab.rev));
}

/**
 * A saved turn's diff tab's own parts: its start checkpoint, and where a file
 * the turn renamed came from — without that, the rename reads as a new file.
 */
export function turnParts(tab: { base?: unknown; origPath?: unknown }): Pick<EditorRef, "base" | "origPath"> {
  if (!isRev(tab.base)) return {};
  return {
    base: tab.base,
    ...(typeof tab.origPath === "string" && tab.origPath ? { origPath: tab.origPath } : {}),
  };
}

/**
 * A diff of the working tree or the index, which lines can be staged and
 * discarded from — not a commit's, nor a turn's.
 */
export function isWorkingDiff(ref: Pick<EditorRef, "rev" | "base">): boolean {
  return !ref.rev && !ref.base;
}

/** What a tab is called: the file's own name. */
export function editorRefName(ref: EditorRef): string {
  const index = ref.rel.lastIndexOf("/");
  return index < 0 ? ref.rel : ref.rel.slice(index + 1);
}
