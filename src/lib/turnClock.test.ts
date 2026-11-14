import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatElapsed,
  nextTurnStart,
  QUIET_MS,
  quietSince,
  turnLabel,
  turnTitle,
} from "./turnClock.ts";

const minute = 60_000;

describe("formatElapsed", () => {
  it("reads to the minute, then hours, then days", () => {
    assert.equal(formatElapsed(0), "");
    assert.equal(formatElapsed(59_999), "");
    assert.equal(formatElapsed(minute), "1m");
    assert.equal(formatElapsed(4 * minute + 59_000), "4m");
    assert.equal(formatElapsed(60 * minute), "1h");
    assert.equal(formatElapsed(65 * minute), "1h 5m");
    assert.equal(formatElapsed(24 * 60 * minute), "1d");
    assert.equal(formatElapsed(51 * 60 * minute), "2d 3h");
  });

  it("never goes negative when clocks disagree", () => {
    assert.equal(formatElapsed(-5 * minute), "");
  });
});

describe("nextTurnStart", () => {
  it("starts a turn when a pane gets busy and keeps it through a question", () => {
    assert.equal(nextTurnStart("idle", "working", undefined, 100), 100);
    assert.equal(nextTurnStart("done", "working", undefined, 100), 100);
    assert.equal(nextTurnStart("failed", "waiting", undefined, 100), 100);
    assert.equal(nextTurnStart("working", "waiting", 40, 100), 40);
    assert.equal(nextTurnStart("waiting", "working", 40, 100), 40);
  });

  it("ends it when the pane stops", () => {
    for (const end of ["idle", "done", "failed"] as const) {
      assert.equal(nextTurnStart("working", end, 40, 100), undefined);
    }
  });

  it("a busy pane with no start on record starts now", () => {
    assert.equal(nextTurnStart("working", "working", undefined, 100), 100);
  });
});

describe("quietSince", () => {
  it("is when a working pane last printed, once that is five minutes ago", () => {
    assert.equal(quietSince("working", 0, 10 * minute, 10 * minute + QUIET_MS - 1), null);
    assert.equal(quietSince("working", 0, 10 * minute, 10 * minute + QUIET_MS), 10 * minute);
  });

  it("counts from the start of the turn when nothing was printed in it", () => {
    assert.equal(quietSince("working", 20 * minute, 3 * minute, 26 * minute), 20 * minute);
    assert.equal(quietSince("working", 20 * minute, undefined, 26 * minute), 20 * minute);
    assert.equal(quietSince("working", 20 * minute, undefined, 24 * minute), null);
  });

  it("never applies to a pane waiting on you or not in a turn", () => {
    assert.equal(quietSince("waiting", 0, 0, 60 * minute), null);
    assert.equal(quietSince("idle", 0, 0, 60 * minute), null);
    assert.equal(quietSince("working", undefined, 0, 60 * minute), null);
  });
});

describe("turnLabel / turnTitle", () => {
  it("says how long a working agent has been at it", () => {
    assert.equal(turnLabel("working", { turnStart: 0 }, 30_000), "Working");
    assert.equal(turnLabel("working", { turnStart: 0 }, 4 * minute), "Working 4m");
    assert.equal(turnLabel("working", {}, 4 * minute), "Working");
    assert.equal(turnTitle("working", { turnStart: 0 }, 4 * minute), "Working 4m");
  });

  it("says it has gone quiet instead, in text", () => {
    const times = { turnStart: 0, quietSince: 2 * minute };
    assert.equal(turnLabel("working", times, 14 * minute), "Quiet 12m");
    assert.equal(turnTitle("working", times, 14 * minute), "Working 14m · quiet 12m");
  });

  it("is nothing for any other state", () => {
    for (const status of ["idle", "waiting", "done", "failed"] as const) {
      assert.equal(turnLabel(status, { turnStart: 0 }, 9 * minute), null);
      assert.equal(turnTitle(status, { turnStart: 0 }, 9 * minute), null);
    }
  });
});
