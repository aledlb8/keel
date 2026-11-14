/**
 * Bringing an open editor up to date with its buffer without disturbing it.
 *
 * A buffer changes under a view for two reasons: the same file is open in
 * another pane and you typed there, or the file was read from disk again
 * because an agent rewrote it. Either way the view used to swap its whole
 * document, which threw the caret to the top, and a reload went into undo
 * history — so Ctrl+Z put back what the agent had replaced, and Ctrl+S then
 * saved that over the agent's work.
 *
 * Now only the span that differs is replaced, so the selection and the scroll
 * position carry across everything around it, and a read from disk is never
 * something you can undo.
 */

import { Annotation, Transaction, type TransactionSpec } from "@codemirror/state";

/** On a change the store pushed into a view, so the view does not echo it back. */
export const fromStore = Annotation.define<boolean>();

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * The one replacement that turns `before` into `after`: everything they share
 * at the start and at the end is left alone. Null when they are equal.
 */
export function minimalChange(before: string, after: string): TextChange | null {
  if (before === after) return null;
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
  // Never split a surrogate pair: a shared part may not end on half of one.
  if (start > 0 && isHigh(before.charCodeAt(start - 1))) start -= 1;
  let end = 0;
  const room = shortest - start;
  while (
    end < room &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end += 1;
  }
  if (end > 0 && isLow(before.charCodeAt(before.length - end))) end -= 1;
  return {
    from: start,
    to: before.length - end,
    insert: after.slice(start, after.length - end),
  };
}

/**
 * The transaction that brings a view showing `current` to `next`. `fromDisk`
 * is a read of the file — loading, reloading — and stays out of undo history;
 * typing that arrives from another pane of the same file stays undoable, as
 * it always was.
 */
export function syncTransaction(
  current: string,
  next: string,
  fromDisk: boolean,
): TransactionSpec | null {
  const change = minimalChange(current, next);
  if (!change) return null;
  return {
    changes: change,
    annotations: fromDisk
      ? [fromStore.of(true), Transaction.addToHistory.of(false)]
      : [fromStore.of(true)],
  };
}
