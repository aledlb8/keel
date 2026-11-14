import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { textDiff } from "./textDiff.ts";

const lines = (count: number, edit: Record<number, string> = {}) =>
  Array.from({ length: count }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

describe("textDiff", () => {
  it("is empty for the same text, whatever the line endings", () => {
    assert.deepEqual(textDiff("a.ts", "a\r\nb\r\n", "a\nb\n", 3).hunks, []);
  });

  it("shows one edited line with its context and numbers", () => {
    const diff = textDiff("a.ts", lines(10), lines(10, { 5: "changed" }), 2);
    assert.equal(diff.hunks.length, 1);
    const hunk = diff.hunks[0]!;
    assert.equal(hunk.header, "@@ -3,5 +3,5 @@");
    assert.deepEqual(
      hunk.lines.map((line) => [line.kind, line.text, line.oldNo, line.newNo]),
      [
        ["ctx", "line 3", 3, 3],
        ["ctx", "line 4", 4, 4],
        ["del", "line 5", 5, null],
        ["add", "changed", null, 5],
        ["ctx", "line 6", 6, 6],
        ["ctx", "line 7", 7, 7],
      ],
    );
  });

  it("keeps changes far apart in hunks of their own, and near ones together", () => {
    const apart = textDiff("a.ts", lines(30), lines(30, { 2: "x", 25: "y" }), 3);
    assert.deepEqual(apart.hunks.map((hunk) => hunk.header), ["@@ -1,5 +1,5 @@", "@@ -22,7 +22,7 @@"]);
    const near = textDiff("a.ts", lines(30), lines(30, { 10: "x", 15: "y" }), 3);
    assert.equal(near.hunks.length, 1);
  });

  it("numbers added and removed lines on their own side", () => {
    const diff = textDiff("a.ts", "a\nb\nc\n", "a\nnew\nb\n", 1);
    const shape = diff.hunks.flatMap((hunk) => hunk.lines.map((line) => `${line.kind}:${line.text}`));
    assert.deepEqual(shape, ["ctx:a", "add:new", "ctx:b", "del:c"]);
    assert.equal(diff.hunks[0]!.header, "@@ -1,3 +1,3 @@");
  });

  it("names the line before an empty side, as git does", () => {
    const diff = textDiff("a.ts", "", "one\n", 3);
    assert.equal(diff.hunks[0]!.header, "@@ -0,0 +1,1 @@");
  });
});
