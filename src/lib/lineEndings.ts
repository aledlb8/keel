/**
 * Line endings, so the editor can work in "\n" while a file keeps its own.
 *
 * CodeMirror splits lines on "\r\n", "\r" and "\n" alike and hands its text
 * back joined with "\n". A CRLF file fed to it as-is came back from the first
 * edit — or the first reload — with every ending swapped, so the buffer no
 * longer equalled the file it was read from: an "Unsaved" dot nobody caused,
 * live reload stopping for that tab, and a save that rewrote every line.
 *
 * So the buffer is always "\n" text, the file as read is kept beside it, and
 * saving puts the file's own endings back.
 */

import { lineChanges } from "./lineDiff.ts";

export type Eol = "\n" | "\r\n" | "\r";

/** What a file with no line break yet gets when lines are added to it. */
export const DEFAULT_EOL: Eol = "\n";

/** Text as the editor holds it: every line ending a "\n". */
export function toEditorText(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

export interface EndedLine {
  line: string;
  /** The ending after this line; `""` for a last line with none. */
  eol: Eol | "";
}

/**
 * Each line of `text` with the ending it had. There is always one more entry
 * than there are endings: the last holds whatever follows the final break,
 * often `""`.
 */
export function splitWithEndings(text: string): EndedLine[] {
  const lines: EndedLine[] = [];
  const pattern = /\r\n|\r|\n/g;
  let start = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    lines.push({ line: text.slice(start, match.index), eol: match[0] as Eol });
    start = match.index + match[0].length;
  }
  lines.push({ line: text.slice(start), eol: "" });
  return lines;
}

/** The ending most of `text`'s lines use (the earliest wins a tie), or `fallback` when it has none. */
export function dominantEol(text: string, fallback: Eol = DEFAULT_EOL): Eol {
  const counts = new Map<Eol, number>();
  for (const { eol } of splitWithEndings(text)) {
    if (eol) counts.set(eol, (counts.get(eol) ?? 0) + 1);
  }
  let best: Eol = fallback;
  let most = 0;
  for (const [eol, count] of counts) {
    if (count > most) {
      best = eol;
      most = count;
    }
  }
  return best;
}

/**
 * `edited` — editor text, "\n" throughout — written back with the endings of
 * `original`, the file as it was read.
 *
 * A file that uses one kind of ending gets it on every line. One that mixes
 * them keeps each untouched line's own ending, and lines that are new or
 * edited take the ending most of the file uses: a save changes only the lines
 * you changed. A file with no line break yet gets `fallback`.
 */
export function restoreLineEndings(
  edited: string,
  original: string,
  fallback: Eol = DEFAULT_EOL,
): string {
  const before = splitWithEndings(original);
  const kinds = new Set(before.map((item) => item.eol).filter(Boolean));
  if (kinds.size <= 1) {
    const eol = (kinds.values().next().value as Eol | undefined) ?? fallback;
    return eol === "\n" ? edited : edited.replace(/\n/g, eol);
  }

  const dominant = dominantEol(original, fallback);
  const after = edited.split("\n");
  // Lines the edit left alone pair up with the line they were; each keeps
  // that line's ending. Everything between pairs is new.
  const endings: Eol[] = new Array<Eol>(after.length);
  let a = 0;
  let b = 0;
  const pairUntil = (to: number) => {
    for (; b < to; a += 1, b += 1) endings[b] = before[a]?.eol || dominant;
  };
  for (const change of lineChanges(
    before.map((item) => item.line),
    after,
  )) {
    pairUntil(change.from);
    for (; b < change.to; b += 1) endings[b] = dominant;
    a += change.removed;
  }
  pairUntil(after.length);

  let out = "";
  after.forEach((line, index) => {
    out += line;
    if (index < after.length - 1) out += endings[index] ?? dominant;
  });
  return out;
}
