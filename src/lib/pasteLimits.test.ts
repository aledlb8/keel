import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { capPaste, PASTE_MAX_CHARS, safeEnd, writeChunks } from "./pasteLimits.ts";

/** One character, two UTF-16 code units. */
const PAIR = String.fromCodePoint(0x1f600);
/** Half a pair with no other half beside it. */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("safeEnd", () => {
  it("leaves an ordinary cut where it is", () => {
    assert.equal(safeEnd("abcdef", 3), 3);
    assert.equal(safeEnd("abc", 10), 3);
    assert.equal(safeEnd("abc", 0), 0);
  });

  it("moves a cut that would split a surrogate pair to before it", () => {
    const text = `ab${PAIR}cd`;
    assert.equal(safeEnd(text, 3), 2);
    assert.equal(safeEnd(text, 4), 4);
  });
});

describe("capPaste", () => {
  it("passes a paste under the limit through untouched", () => {
    assert.deepEqual(capPaste("hello"), { text: "hello", cut: false, total: 5 });
    const exact = "x".repeat(PASTE_MAX_CHARS);
    assert.equal(capPaste(exact).cut, false);
  });

  it("says when it cut, and how long the paste was", () => {
    const long = "x".repeat(PASTE_MAX_CHARS + 10);
    const capped = capPaste(long);
    assert.equal(capped.cut, true);
    assert.equal(capped.text.length, PASTE_MAX_CHARS);
    assert.equal(capped.total, PASTE_MAX_CHARS + 10);
  });

  it("never ends on half a character", () => {
    const capped = capPaste(`abc${PAIR}def`, 4);
    assert.equal(capped.text, "abc");
    assert.equal(capped.cut, true);
  });
});

describe("writeChunks", () => {
  it("joins back into exactly what went in, with no character split", () => {
    const data = `${"a".repeat(5)}${PAIR}${"b".repeat(7)}${PAIR}`;
    for (const size of [1, 2, 3, 4, 5, 6, 7, 100]) {
      const chunks = writeChunks(data, size);
      assert.equal(chunks.join(""), data, `size ${size}`);
      for (const chunk of chunks) {
        assert.ok(chunk.length <= Math.max(size, 2), `size ${size}`);
        assert.doesNotMatch(chunk, LONE, `size ${size}`);
      }
    }
  });

  it("splits on the write size when nothing is in the way", () => {
    const chunks = writeChunks("x".repeat(10), 4);
    assert.deepEqual(chunks.map((chunk) => chunk.length), [4, 4, 2]);
  });

  it("returns nothing for nothing", () => {
    assert.deepEqual(writeChunks(""), []);
  });
});
