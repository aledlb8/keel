import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { moveInList } from "./listKeys.ts";

describe("moveInList", () => {
  it("steps down and up, stopping at the bottom", () => {
    assert.equal(moveInList(0, 3, "ArrowDown"), 1);
    assert.equal(moveInList(2, 3, "ArrowDown"), null);
    assert.equal(moveInList(2, 3, "ArrowUp"), 1);
  });

  it("hands focus back above the list from the first row", () => {
    assert.equal(moveInList(0, 3, "ArrowUp"), -1);
  });

  it("jumps to either end", () => {
    assert.equal(moveInList(1, 3, "Home"), 0);
    assert.equal(moveInList(1, 3, "End"), 2);
    assert.equal(moveInList(0, 3, "Home"), null);
    assert.equal(moveInList(2, 3, "End"), null);
  });

  it("ignores other keys and empty lists", () => {
    assert.equal(moveInList(0, 3, "ArrowRight"), null);
    assert.equal(moveInList(0, 0, "ArrowDown"), null);
  });
});
