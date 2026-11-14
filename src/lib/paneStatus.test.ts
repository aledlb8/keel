import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  louder,
  mostUrgent,
  needsYou,
  needsYouPhrase,
  needsYouRank,
} from "./paneStatus.ts";

describe("needsYou", () => {
  it("is a question, a failure or an unseen finish, never work under way", () => {
    assert.deepEqual(
      (["idle", "working", "waiting", "failed", "done", undefined] as const).map(needsYou),
      [false, false, true, true, true, false],
    );
  });

  it("ranks a blocked agent before a failed one before a finished one", () => {
    assert.ok(needsYouRank("waiting") < needsYouRank("failed"));
    assert.ok(needsYouRank("failed") < needsYouRank("done"));
  });
});

describe("mostUrgent", () => {
  it("picks the state that needs you most, ignoring the rest", () => {
    assert.equal(mostUrgent(["done", "working", "failed", "idle"]), "failed");
    assert.equal(mostUrgent(["done", "waiting", "failed"]), "waiting");
    assert.equal(mostUrgent(["done", undefined]), "done");
    assert.equal(mostUrgent(["working", "idle", undefined]), null);
    assert.equal(mostUrgent([]), null);
  });
});

describe("louder", () => {
  it("puts stopped agents above work under way, and work above a finish", () => {
    assert.equal(louder("done", "working"), "working");
    assert.equal(louder("working", "failed"), "failed");
    assert.equal(louder("failed", "waiting"), "waiting");
    assert.equal(louder("waiting", "done"), "waiting");
    assert.equal(louder(null, "done"), "done");
    assert.equal(louder("done", null), "done");
  });
});

describe("needsYouPhrase", () => {
  it("says what happened in plain words", () => {
    assert.equal(needsYouPhrase("waiting"), "needs input");
    assert.equal(needsYouPhrase("failed"), "stopped on an error");
    assert.equal(needsYouPhrase("done"), "finished");
  });
});
