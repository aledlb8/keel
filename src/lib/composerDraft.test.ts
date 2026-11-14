import assert from "node:assert/strict";
import { it } from "node:test";

import { ComposerDraft } from "./composerDraft.ts";

const yours = { asking: false, scripted: false };

it("a message you are writing is a draft until you send it", () => {
  const draft = new ComposerDraft();
  assert.equal(draft.since, null);
  draft.input("f", 10, yours);
  draft.input("ix the", 20, yours);
  assert.equal(draft.since, 10);
  draft.input("\r", 30, yours);
  assert.equal(draft.since, null);
});

it("pasting is writing, deleting it all or Ctrl+C clears it, and keys that move nothing are not", () => {
  const draft = new ComposerDraft();
  for (const report of ["\x1b[I", "\x1b[A", "\x1b[O", "\t"]) draft.input(report, 1, yours);
  assert.equal(draft.since, null);
  draft.input("\x1b[200~see this diff\nline two\x1b[201~", 2, yours);
  assert.equal(draft.since, 2);
  draft.input("\x03", 3, yours);
  assert.equal(draft.since, null);
  draft.input("ab", 4, yours);
  draft.input("\x7f", 5, yours);
  assert.equal(draft.since, 4);
  draft.input("\x7f", 6, yours);
  assert.equal(draft.since, null);
  // A paste split over two reads.
  draft.input("\x1b[200~first half", 7, yours);
  draft.input(" second half\x1b[201~", 8, yours);
  assert.equal(draft.since, 7);
});

it("what Keel types and sends itself is not yours, but its Enter sends what was there", () => {
  const draft = new ComposerDraft();
  draft.input("\x1b[200~queued follow-up\x1b[201~", 1, { asking: false, scripted: true });
  assert.equal(draft.since, null);
  draft.input("half a thought", 2, yours);
  draft.input("\r", 3, { asking: false, scripted: true });
  assert.equal(draft.since, null);
});

it("keys that answer a question leave the prompt as it was", () => {
  const draft = new ComposerDraft();
  draft.input("later: also check the docs", 1, yours);
  const asking = { asking: true, scripted: false };
  draft.input("1", 2, asking);
  draft.input("\r", 3, asking);
  draft.input("\x03", 4, asking);
  assert.equal(draft.since, 1, "still in the prompt after the question");
  const fresh = new ComposerDraft();
  fresh.input("y", 5, asking);
  assert.equal(fresh.since, null);
});
