import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { history, undo, undoDepth } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";

import { fromStore, minimalChange, syncTransaction } from "./editorSync.ts";

function apply(before: string, after: string): string {
  const change = minimalChange(before, after);
  if (!change) return before;
  return before.slice(0, change.from) + change.insert + before.slice(change.to);
}

describe("minimalChange", () => {
  it("replaces only the span that differs", () => {
    assert.deepEqual(minimalChange("one\ntwo\nthree\n", "one\nTWO\nthree\n"), {
      from: 4,
      to: 7,
      insert: "TWO",
    });
    assert.equal(minimalChange("same", "same"), null);
  });

  it("handles insertions, deletions and repeated text at the seams", () => {
    for (const [before, after] of [
      ["abc", "abXbc"],
      ["aaaa", "aa"],
      ["", "new"],
      ["gone", ""],
      ["x\nx\nx\n", "x\nx\n"],
    ] as const) {
      assert.equal(apply(before, after), after);
    }
  });

  it("never cuts an emoji in half", () => {
    const change = minimalChange("a😀b", "a😃b");
    assert.ok(change);
    assert.equal(change.from, 1);
    assert.equal(change.to, 3);
    assert.equal(change.insert, "😃");
  });
});

describe("syncTransaction", () => {
  const doc = "first\nsecond\nthird\n";

  it("keeps the caret where it was when a line above it changes", () => {
    // Caret at the start of "third".
    let state = EditorState.create({ doc, selection: EditorSelection.cursor(13) });
    const spec = syncTransaction(doc, "first line\nsecond\nthird\n", true);
    assert.ok(spec);
    state = state.update(spec).state;
    assert.equal(state.doc.toString(), "first line\nsecond\nthird\n");
    assert.equal(state.doc.lineAt(state.selection.main.head).text, "third");
    assert.equal(state.selection.main.head, 18);
  });

  it("puts a read from disk out of undo's reach", () => {
    let state = EditorState.create({ doc, extensions: [history()] });
    // Something you typed, which undo should still take back.
    state = state.update({ changes: { from: 0, insert: "> " } }).state;
    const typed = state.doc.toString();
    const agent = typed.replace("second", "rewritten by an agent");
    const spec = syncTransaction(typed, agent, true);
    assert.ok(spec);
    const tr = state.update(spec);
    assert.equal(tr.annotation(fromStore), true);
    state = tr.state;
    assert.equal(undoDepth(state), 1);
    let undone = state;
    undo({ state, dispatch: (next) => { undone = next.state; } });
    // Your typing comes back out; the agent's write stays.
    assert.equal(undone.doc.toString(), agent.slice(2));
  });

  it("keeps typing from another pane undoable", () => {
    let state = EditorState.create({ doc, extensions: [history()] });
    const spec = syncTransaction(doc, `${doc}more\n`, false);
    assert.ok(spec);
    state = state.update(spec).state;
    assert.equal(undoDepth(state), 1);
  });
});
