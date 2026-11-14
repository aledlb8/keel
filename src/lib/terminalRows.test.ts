import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { IBuffer, IBufferCell, IBufferLine } from "@xterm/xterm";

import { findPaths } from "./terminalLinks.ts";
import { logicalLine, rangeOf, touchesRow } from "./terminalRows.ts";

type Cell = { chars: string; width: number };

/**
 * A stand-in for xterm's buffer. Each row is a string padded to `cols`; `*`
 * before a row marks it soft-wrapped from the one above. A `＊` (fullwidth)
 * takes two cells, the way xterm stores it: the character, then an empty cell
 * of width 0.
 */
function buffer(cols: number, rows: string[]): Pick<IBuffer, "getLine" | "getNullCell"> {
  const lines = rows.map((spec) => {
    const isWrapped = spec.startsWith("*");
    const text = isWrapped ? spec.slice(1) : spec;
    const cells: Cell[] = [];
    for (const ch of text) {
      if (ch === "＊") {
        cells.push({ chars: ch, width: 2 }, { chars: "", width: 0 });
      } else if (ch === "_") {
        // A wide character that would not fit: the row ends in an empty cell.
        cells.push({ chars: "", width: 1 });
      } else {
        cells.push({ chars: ch, width: 1 });
      }
    }
    while (cells.length < cols) cells.push({ chars: "", width: 1 });
    return { isWrapped, cells };
  });
  let current: Cell = { chars: "", width: 1 };
  const cell = {
    getChars: () => current.chars,
    getWidth: () => current.width,
  } as unknown as IBufferCell;
  return {
    getNullCell: () => cell,
    getLine: (y: number) => {
      const line = lines[y];
      if (!line) return undefined;
      return {
        isWrapped: line.isWrapped,
        length: cols,
        getCell: (x: number) => {
          const found = line.cells[x];
          if (!found) return undefined;
          current = found;
          return cell;
        },
      } as unknown as IBufferLine;
    },
  };
}

describe("logicalLine", () => {
  it("reads one row, trailing blanks dropped", () => {
    const line = logicalLine(buffer(12, ["see a.ts"]), 0);
    assert.equal(line.text, "see a.ts");
    assert.equal(line.cols[4], 4);
  });

  it("joins a soft-wrapped path from whichever of its rows is asked", () => {
    const rows = buffer(9, ["at src/li", "*b/tree.ts", "*:42 ok", "next row"]);
    for (const row of [0, 1, 2]) {
      assert.equal(logicalLine(rows, row).text, "at src/lib/tree.ts:42 ok");
    }
    assert.equal(logicalLine(rows, 3).text, "next row");
  });

  it("maps a wrapped path back to the cells it covers", () => {
    const rows = buffer(9, ["at src/li", "*b/tree.ts", "*:42 ok"]);
    const line = logicalLine(rows, 1);
    const [match] = findPaths(line.text);
    assert.equal(match?.path, "src/lib/tree.ts");
    assert.equal(match?.line, 42);
    assert.deepEqual(rangeOf(line, match!.start, match!.end), {
      start: { x: 4, y: 1 },
      end: { x: 3, y: 3 },
    });
    assert.equal(touchesRow(line, match!.start, match!.end, 0), true);
    assert.equal(touchesRow(line, match!.start, match!.end, 2), true);
    assert.equal(touchesRow(line, match!.start, match!.end, 3), false);
  });

  it("counts a wide character as one character over two cells", () => {
    const line = logicalLine(buffer(12, ["＊ a.ts"]), 0);
    assert.equal(line.text, "＊ a.ts");
    // `a` sits after the two cells of the wide character and a space.
    assert.equal(line.cols[2], 3);
    assert.deepEqual(rangeOf(line, 0, 1), { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } });
  });

  it("skips the blank a wide character leaves at the end of a wrapped row", () => {
    const line = logicalLine(buffer(4, ["abc_", "*＊d"]), 0);
    assert.equal(line.text, "abc＊d");
  });

  it("keeps real blanks inside a line", () => {
    assert.equal(logicalLine(buffer(4, ["ab  ", "*cd"]), 0).text, "ab  cd");
  });
});
