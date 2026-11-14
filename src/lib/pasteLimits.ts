/**
 * How much text goes into a terminal at once, and where it may be cut.
 *
 * Both limits count UTF-16 code units, which is what JavaScript strings are
 * made of. A character outside the Basic Multilingual Plane — most emoji, many
 * CJK extensions — is two of them, a surrogate pair, and a cut between the two
 * halves turns it into two broken characters (U+FFFD) on the other side of the
 * IPC. So every cut here lands before a pair, never inside one.
 */

/** xterm will happily feed a multi-megabyte clipboard into `onData`. */
export const PASTE_MAX_CHARS = 256 * 1024;

/** Matches the Rust writer chunk so a huge paste yields instead of one IPC stall. */
export const WRITE_CHUNK = 64 * 1024;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * The end to slice `text` at, as close to `end` as possible without leaving
 * the first half of a surrogate pair on its own.
 */
export function safeEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(end - 1)) ? end - 1 : end;
}

export interface CappedPaste {
  text: string;
  /** Something was left out. */
  cut: boolean;
  /** How long the text was before the cut. */
  total: number;
}

/** The part of `text` a terminal will take in one paste. */
export function capPaste(text: string, max: number = PASTE_MAX_CHARS): CappedPaste {
  if (text.length <= max) return { text, cut: false, total: text.length };
  return { text: text.slice(0, safeEnd(text, max)), cut: true, total: text.length };
}

/** `data` in pieces of at most `size` code units, no pair split between two. */
export function writeChunks(data: string, size: number = WRITE_CHUNK): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < data.length) {
    let end = safeEnd(data, offset + size);
    // Only a size of one can land here: the pair goes out whole.
    if (end <= offset) end = Math.min(offset + 2, data.length);
    chunks.push(data.slice(offset, end));
    offset = end;
  }
  return chunks;
}
