import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { diffTabId, editorRefId, isWorkingDiff } from "./editorRefs.ts";

const START = "a".repeat(40);
const END = "b".repeat(40);

describe("diff tab ids", () => {
  it("keep the working tree, the index and a commit apart as before", () => {
    assert.equal(diffTabId("a.ts", false), "diff:work:a.ts");
    assert.equal(diffTabId("a.ts", true), "diff:staged:a.ts");
    assert.equal(diffTabId("a.ts", false, "abc1234"), "diff:rev:abc1234:a.ts");
  });

  it("name a turn's diff by both ends, or by its start and now", () => {
    assert.equal(diffTabId("a.ts", false, END, START), `diff:turn:${START}..${END}:a.ts`);
    assert.equal(diffTabId("a.ts", false, null, START), `diff:turn:${START}..now:a.ts`);
    assert.equal(
      editorRefId({ kind: "diff", rel: "a.ts", staged: false, base: START }),
      `diff:turn:${START}..now:a.ts`,
    );
    // A layout saved before turns existed names its tabs exactly as it did.
    assert.equal(
      editorRefId({ kind: "diff", rel: "a.ts", staged: false, rev: END }),
      `diff:rev:${END}:a.ts`,
    );
  });

  it("only call a working-tree or index diff one you can stage from", () => {
    assert.ok(isWorkingDiff({}));
    assert.ok(!isWorkingDiff({ rev: END }));
    assert.ok(!isWorkingDiff({ base: START }));
    assert.ok(!isWorkingDiff({ base: START, rev: END }));
  });
});
