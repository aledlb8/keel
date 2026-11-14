/**
 * A terminal row as text, and back again.
 *
 * Links are found in text, but drawn on cells. A row the terminal soft-wrapped
 * belongs with the rows around it — a long path printed past the right edge is
 * one path — so the text is the whole wrapped line, and every character keeps
 * the cell it came from. Wide characters take two cells and one character;
 * the cell a wide character could not fit into at the end of a row is skipped.
 *
 * Only xterm's types are used, so this runs against a stand-in buffer in tests.
 */

import type { IBuffer, IBufferRange } from "@xterm/xterm";

/** How far up and down a soft-wrapped line is followed. */
const MAX_WRAPPED_ROWS = 24;

/** One logical line, and the cell under each of its UTF-16 units. */
export interface LogicalLine {
  text: string;
  /** 0-based buffer row. */
  rows: number[];
  /** 0-based column. */
  cols: number[];
  widths: number[];
}

/** The logical line that 0-based buffer row `row` is part of, trailing blanks dropped. */
export function logicalLine(
  buffer: Pick<IBuffer, "getLine" | "getNullCell">,
  row: number,
): LogicalLine {
  let top = row;
  while (top > 0 && row - top < MAX_WRAPPED_ROWS && buffer.getLine(top)?.isWrapped) top -= 1;
  let bottom = row;
  while (bottom - top < MAX_WRAPPED_ROWS * 2 && buffer.getLine(bottom + 1)?.isWrapped) bottom += 1;

  const line: LogicalLine = { text: "", rows: [], cols: [], widths: [] };
  const cell = buffer.getNullCell();
  for (let y = top; y <= bottom; y += 1) {
    const current = buffer.getLine(y);
    if (!current) break;
    for (let x = 0; x < current.length; x += 1) {
      if (!current.getCell(x, cell)) break;
      const width = cell.getWidth();
      // The right half of a wide character.
      if (width === 0) continue;
      let chars = cell.getChars();
      if (!chars) {
        // A wide character that did not fit at the end of a row leaves a blank
        // cell there; it is not a space in the text.
        if (x === current.length - 1 && y < bottom) continue;
        chars = " ";
      }
      for (let unit = 0; unit < chars.length; unit += 1) {
        line.rows.push(y);
        line.cols.push(x);
        line.widths.push(width);
      }
      line.text += chars;
    }
  }
  const kept = line.text.replace(/\s+$/, "").length;
  line.text = line.text.slice(0, kept);
  line.rows.length = kept;
  line.cols.length = kept;
  line.widths.length = kept;
  return line;
}

/** Buffer coordinates of `[start, end)` in the line: 1-based, end inclusive, as xterm wants them. */
export function rangeOf(line: LogicalLine, start: number, end: number): IBufferRange | null {
  const last = end - 1;
  const fromRow = line.rows[start];
  const fromCol = line.cols[start];
  const toRow = line.rows[last];
  const toCol = line.cols[last];
  const toWidth = line.widths[last];
  if (
    fromRow === undefined ||
    fromCol === undefined ||
    toRow === undefined ||
    toCol === undefined ||
    toWidth === undefined
  ) {
    return null;
  }
  return {
    start: { x: fromCol + 1, y: fromRow + 1 },
    end: { x: toCol + toWidth, y: toRow + 1 },
  };
}

/** Whether `[start, end)` of the line has any of its text on 0-based row `row`. */
export function touchesRow(line: LogicalLine, start: number, end: number, row: number): boolean {
  const first = line.rows[start];
  const last = line.rows[end - 1];
  return first !== undefined && last !== undefined && first <= row && row <= last;
}
