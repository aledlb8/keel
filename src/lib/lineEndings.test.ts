import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dominantEol,
  restoreLineEndings,
  splitWithEndings,
  toEditorText,
} from "./lineEndings.ts";

describe("toEditorText", () => {
  it("turns every ending into a newline, as CodeMirror would", () => {
    assert.equal(toEditorText("a\r\nb\r\n"), "a\nb\n");
    assert.equal(toEditorText("a\rb\nc\r\n"), "a\nb\nc\n");
    assert.equal(toEditorText("plain\n"), "plain\n");
  });
});

describe("splitWithEndings", () => {
  it("keeps each line's own ending, and what follows the last", () => {
    assert.deepEqual(splitWithEndings("a\r\nb\nc"), [
      { line: "a", eol: "\r\n" },
      { line: "b", eol: "\n" },
      { line: "c", eol: "" },
    ]);
    assert.deepEqual(splitWithEndings("a\n"), [
      { line: "a", eol: "\n" },
      { line: "", eol: "" },
    ]);
    assert.deepEqual(splitWithEndings(""), [{ line: "", eol: "" }]);
  });
});

describe("dominantEol", () => {
  it("picks the ending most lines use", () => {
    assert.equal(dominantEol("a\r\nb\r\nc\n"), "\r\n");
    assert.equal(dominantEol("a\nb\nc\r\n"), "\n");
    assert.equal(dominantEol("one line", "\r\n"), "\r\n");
  });
});

describe("restoreLineEndings", () => {
  it("round-trips an untouched CRLF file byte for byte", () => {
    const disk = "one\r\ntwo\r\nthree\r\n";
    assert.equal(restoreLineEndings(toEditorText(disk), disk), disk);
  });

  it("writes a CRLF file's edits with CRLF", () => {
    const disk = "one\r\ntwo\r\n";
    assert.equal(restoreLineEndings("one\nTWO\nthree\n", disk), "one\r\nTWO\r\nthree\r\n");
  });

  it("leaves an LF file as LF", () => {
    assert.equal(restoreLineEndings("a\nb\n", "a\n"), "a\nb\n");
  });

  it("keeps a missing final newline missing", () => {
    const disk = "a\r\nb";
    assert.equal(restoreLineEndings(toEditorText(disk), disk), disk);
  });

  it("gives a file with no line break the fallback", () => {
    assert.equal(restoreLineEndings("a\nb", "a", "\r\n"), "a\r\nb");
    assert.equal(restoreLineEndings("a\nb", "a"), "a\nb");
  });

  it("changes only the lines you changed in a file that mixes endings", () => {
    const disk = "keep crlf\r\nkeep lf\nedit me\r\nlast\r\n";
    const edited = "keep crlf\nkeep lf\nedited\nnew line\nlast\n";
    assert.equal(
      restoreLineEndings(edited, disk),
      "keep crlf\r\nkeep lf\nedited\r\nnew line\r\nlast\r\n",
    );
    assert.equal(restoreLineEndings(toEditorText(disk), disk), disk);
  });

  it("follows lines that moved in a mixed file", () => {
    const disk = "a\nb\r\nc\r\n";
    // "a" deleted; "b" and "c" keep the ending they had.
    assert.equal(restoreLineEndings("b\nc\n", disk), "b\r\nc\r\n");
    // A line appended after a last line that had no ending.
    assert.equal(restoreLineEndings("x\ny\nz", "x\ny\r\nz"), "x\ny\r\nz");
    assert.equal(restoreLineEndings("x\ny\nz\nw", "x\ny\r\nz"), "x\ny\r\nz\nw");
  });
});
