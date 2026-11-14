import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addTurn,
  changedSince,
  headMoved,
  latestTurn,
  NO_END,
  noteOverlaps,
  overlapping,
  patchTurn,
  repoKey,
  repoTurns,
  restoreBlock,
  restoreMessage,
  restorePaths,
  rewindBlock,
  runningTurn,
  sameRepo,
  SHARED_TURN,
  sharers,
  totals,
  turnChangeSource,
  turnDiffRef,
  turnEdges,
  turnId,
  turnLength,
  turnOfDiff,
  TURNS_PER_PANE,
  type Turn,
} from "./turns.ts";
import type { CommitFile } from "./workspace.ts";

const minute = 60_000;
const REPO = "C:/code/app";

function turn(paneId: string, startedAt: number, extra: Partial<Turn> = {}): Turn {
  return {
    id: turnId(paneId, startedAt),
    paneId,
    projectId: "p",
    agentId: "claude",
    title: paneId,
    folder: REPO,
    repo: REPO,
    startedAt,
    endedAt: startedAt + 5 * minute,
    start: "a".repeat(40),
    end: "b".repeat(40),
    startHead: "c".repeat(40),
    endHead: "c".repeat(40),
    pendingStart: false,
    pendingEnd: false,
    missing: null,
    endMissing: null,
    failed: false,
    sharedWith: [],
    ...extra,
  };
}

function file(path: string, added = 0, removed = 0, origPath: string | null = null): CommitFile {
  return {
    path,
    origPath,
    status: origPath ? "renamed" : "modified",
    stat: { added, removed, binary: false },
  };
}

describe("repoKey", () => {
  it("compares Windows folders without case or slash direction", () => {
    assert.equal(repoKey("C:\\Code\\App\\"), repoKey("c:/code/app"));
    assert.ok(sameRepo("C:/Code/App", "c:\\code\\app"));
    assert.ok(!sameRepo("C:/code/app", "C:/code/app-www"));
  });

  it("keeps case where the OS does", () => {
    assert.notEqual(repoKey("/home/me/App"), repoKey("/home/me/app"));
  });

  it("never matches an unknown repository", () => {
    assert.ok(!sameRepo(null, REPO));
    assert.ok(!sameRepo(null, null));
  });
});

describe("addTurn", () => {
  it("puts the newest first and keeps each pane's last few", () => {
    let turns: Turn[] = [];
    for (let i = 0; i < TURNS_PER_PANE + 3; i++) turns = addTurn(turns, turn("one", i * minute));
    turns = addTurn(turns, turn("two", 100 * minute));
    assert.equal(turns.filter((item) => item.paneId === "one").length, TURNS_PER_PANE);
    assert.equal(turns[0]!.paneId, "two");
    // The oldest of pane one went; the newest stayed.
    assert.ok(turns.some((item) => item.startedAt === (TURNS_PER_PANE + 2) * minute));
    assert.ok(!turns.some((item) => item.paneId === "one" && item.startedAt === 0));
  });

  it("replaces a turn with the same id rather than doubling it", () => {
    const first = turn("one", 0);
    const turns = addTurn(addTurn([], first), { ...first, title: "renamed" });
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.title, "renamed");
  });
});

describe("patchTurn", () => {
  it("changes one turn and leaves a missing one alone", () => {
    const turns = [turn("one", 0), turn("two", minute)];
    const patched = patchTurn(turns, turns[1]!.id, { end: null });
    assert.equal(patched[1]!.end, null);
    assert.equal(patched[0], turns[0]);
    assert.equal(patchTurn(turns, "gone", { end: null }), turns);
  });
});

describe("running and latest", () => {
  it("finds the turn still going, and the newest either way", () => {
    const turns = [
      turn("one", 10 * minute, { endedAt: null }),
      turn("one", 0),
      turn("two", 5 * minute),
    ];
    assert.equal(runningTurn(turns, "one")?.startedAt, 10 * minute);
    assert.equal(runningTurn(turns, "two"), undefined);
    assert.equal(latestTurn(turns, "one")?.startedAt, 10 * minute);
    assert.equal(latestTurn(turns, "three"), undefined);
  });
});

describe("repoTurns", () => {
  it("lists one work tree's turns newest first", () => {
    const turns = [
      turn("one", 0),
      turn("two", 2 * minute, { repo: "c:\\CODE\\app" }),
      turn("three", minute, { repo: "C:/elsewhere" }),
      turn("four", 3 * minute, { repo: null }),
    ];
    assert.deepEqual(
      repoTurns(turns, REPO).map((item) => item.paneId),
      ["two", "one"],
    );
    assert.deepEqual(repoTurns(turns, null), []);
  });
});

describe("turnEdges", () => {
  it("names panes that began and ended a turn", () => {
    assert.deepEqual(turnEdges({}, { a: 1 }), { began: ["a"], ended: [] });
    assert.deepEqual(turnEdges({ a: 1, b: 2 }, { a: 1 }), { began: [], ended: ["b"] });
    assert.deepEqual(turnEdges({ a: 1 }, { a: 1 }), { began: [], ended: [] });
  });

  it("reads a start that moved as one turn ending and the next beginning", () => {
    assert.deepEqual(turnEdges({ a: 1 }, { a: 5 }), { began: ["a"], ended: ["a"] });
  });
});

describe("overlapping", () => {
  const now = 60 * minute;

  it("finds another pane's turn in the same repository that ran meanwhile", () => {
    const mine = turn("one", 10 * minute, { endedAt: 20 * minute });
    const during = turn("two", 15 * minute, { endedAt: 30 * minute });
    const before = turn("three", 0, { endedAt: 10 * minute });
    const after = turn("four", 20 * minute, { endedAt: 25 * minute });
    const elsewhere = turn("five", 12 * minute, { repo: "C:/other" });
    const unknown = turn("six", 12 * minute, { repo: null });
    const turns = [mine, during, before, after, elsewhere, unknown];
    // Touching at an edge is not overlapping: one ended as the other began.
    assert.deepEqual(overlapping(turns, mine, now).map((item) => item.paneId), ["two"]);
  });

  it("counts a turn that is still running as running until now", () => {
    const mine = turn("one", 10 * minute, { endedAt: null });
    const later = turn("two", 50 * minute, { endedAt: null });
    assert.deepEqual(overlapping([mine, later], mine, now).map((item) => item.paneId), ["two"]);
    const finished = turn("one", 10 * minute, { endedAt: 20 * minute });
    assert.deepEqual(overlapping([finished, later], finished, now), []);
  });

  it("never counts the same pane's own turns", () => {
    const mine = turn("one", 10 * minute, { endedAt: 20 * minute });
    const next = turn("one", 15 * minute, { endedAt: 25 * minute });
    assert.deepEqual(overlapping([mine, next], mine, now), []);
  });
});

describe("rewindBlock", () => {
  const now = 60 * minute;

  it("lets a finished, unshared turn with checkpoints go back", () => {
    const mine = turn("one", 0);
    assert.equal(rewindBlock(mine, [mine], now), null);
  });

  it("refuses while that agent is still working, on this turn or the next", () => {
    const running = turn("one", 0, { endedAt: null });
    assert.match(rewindBlock(running, [running], now) ?? "", /still working/);
    const done = turn("one", 0);
    const next = turn("one", 10 * minute, { endedAt: null });
    assert.match(rewindBlock(done, [next, done], now) ?? "", /working again/);
  });

  it("refuses a turn another agent shared, pointing at one file at a time", () => {
    const mine = turn("one", 0, { endedAt: 10 * minute });
    const other = turn("two", 5 * minute, { endedAt: 8 * minute });
    assert.match(rewindBlock(mine, [mine, other], now) ?? "", /one at a time/);
    // Restoring a single file is still allowed.
    assert.equal(restoreBlock(mine, [mine, other]), null);
  });

  it("refuses a turn with no start checkpoint, or an end still being recorded", () => {
    const none = turn("one", 0, { start: null, missing: "git took too long" });
    assert.match(rewindBlock(none, [none], now) ?? "", /no checkpoint/);
    assert.match(restoreBlock(none, [none]) ?? "", /no checkpoint/);
    const recording = turn("one", 0, { pendingEnd: true });
    assert.match(rewindBlock(recording, [recording], now) ?? "", /still being recorded/);
  });

  it("refuses a whole turn whose end has no checkpoint, even with nobody else around", () => {
    // Measured to now, its change set holds everything since it ended.
    const ended = turn("one", 0, { end: null, endMissing: "git took too long" });
    assert.equal(rewindBlock(ended, [ended], now), NO_END);
    // Later turns of other agents, after it ended, don't overlap it — and
    // still must not be swept into its rewind.
    const later = turn("two", 20 * minute, { endedAt: 30 * minute });
    assert.equal(rewindBlock(ended, [ended, later], now), NO_END);
    // Its files can still go back one at a time.
    assert.equal(restoreBlock(ended, [ended, later]), null);
  });
});

describe("noteOverlaps", () => {
  it("keeps an overlap on the turn once the other turn's pane has dropped it", () => {
    // A runs long; B's turn starts in the same repository while it does.
    const a = turn("one", 0, { endedAt: null, end: null });
    let turns = addTurn([], a);
    const b = turn("two", 5 * minute, { endedAt: null, end: null, repo: null });
    turns = addTurn(turns, b);
    // B's work tree becomes known when its start checkpoint comes back.
    turns = noteOverlaps(patchTurn(turns, b.id, { repo: REPO }), b.id, 6 * minute);
    assert.deepEqual(turns.find((item) => item.id === a.id)?.sharedWith, [b.id]);
    assert.deepEqual(turns.find((item) => item.id === b.id)?.sharedWith, [a.id]);
    // Both end; A has its checkpoints.
    turns = patchTurn(turns, b.id, { endedAt: 8 * minute, end: "e".repeat(40) });
    turns = patchTurn(turns, a.id, { endedAt: 20 * minute, end: "f".repeat(40) });
    // Then B's pane runs ten more turns, after A's end, and drops the one
    // that overlapped.
    for (let i = 0; i < TURNS_PER_PANE; i++) {
      turns = addTurn(turns, turn("two", (30 + i * 10) * minute));
    }
    assert.ok(!turns.some((item) => item.id === b.id));
    const kept = turns.find((item) => item.id === a.id)!;
    assert.equal(rewindBlock(kept, turns, 200 * minute), SHARED_TURN);
    assert.deepEqual(sharers(turns, kept, 200 * minute), { listed: [], count: 1 });
  });

  it("changes nothing when there is no overlap or nothing new", () => {
    const a = turn("one", 0, { endedAt: 5 * minute });
    const b = turn("two", 10 * minute, { endedAt: 15 * minute });
    const turns = [b, a];
    assert.equal(noteOverlaps(turns, b.id, 20 * minute), turns);
    const c = turn("three", 2 * minute, { endedAt: 3 * minute });
    const once = noteOverlaps([c, ...turns], c.id, 20 * minute);
    assert.equal(noteOverlaps(once, c.id, 20 * minute), once);
  });
});

describe("turnDiffRef", () => {
  it("diffs start to end once the turn has ended", () => {
    assert.deepEqual(turnDiffRef(turn("one", 0), "src/a.ts"), {
      kind: "diff",
      rel: "src/a.ts",
      staged: false,
      base: "a".repeat(40),
      rev: "b".repeat(40),
    });
  });

  it("diffs start to now while it runs or when its end has no checkpoint", () => {
    const running = turn("one", 0, { endedAt: null, end: null });
    assert.deepEqual(turnDiffRef(running, "a.ts"), {
      kind: "diff",
      rel: "a.ts",
      staged: false,
      base: "a".repeat(40),
    });
    assert.equal(turnDiffRef(turn("one", 0, { start: null }), "a.ts"), null);
  });

  it("finds the turn a diff tab belongs to", () => {
    const done = turn("one", 0);
    const running = turn("two", minute, { start: "d".repeat(40), end: null, endedAt: null });
    assert.equal(turnOfDiff([done, running], "a".repeat(40), "b".repeat(40)), done);
    assert.equal(turnOfDiff([done, running], "d".repeat(40), undefined), running);
    assert.equal(turnOfDiff([done], "e".repeat(40), undefined), undefined);
  });
});

describe("turnChangeSource", () => {
  it("tells a turn's diff by agent and time, to its end or to now", () => {
    const done = turnChangeSource(turn("one", 0), "Claude", "b".repeat(40));
    assert.equal(done.kind, "turn");
    if (done.kind !== "turn") return;
    assert.equal(done.agent, "Claude");
    assert.equal(done.untilNow, false);
    assert.ok(done.from && done.to);
    assert.ok(!JSON.stringify(done).includes("a".repeat(7)), "no checkpoint id");

    const live = turnChangeSource(turn("one", 0, { endedAt: null, end: null }), "Claude", undefined);
    assert.ok(live.kind === "turn" && live.untilNow && live.from && live.to === null);

    assert.deepEqual(turnChangeSource(undefined, null, "b".repeat(40)), {
      kind: "turn",
      agent: null,
      from: null,
      to: null,
      untilNow: false,
    });
  });
});

describe("a turn's figures", () => {
  it("adds up lines and says when HEAD moved", () => {
    assert.deepEqual(totals([file("a", 3, 1), file("b", 2, 0), { ...file("c"), stat: null }]), {
      added: 5,
      removed: 1,
    });
    assert.ok(!headMoved(turn("one", 0)));
    assert.ok(headMoved(turn("one", 0, { endHead: "d".repeat(40) })));
    assert.ok(!headMoved(turn("one", 0, { startHead: null, endHead: "d".repeat(40) })));
  });

  it("reads how long it ran, running ones up to now", () => {
    assert.equal(turnLength(turn("one", 0), 0), "5m");
    assert.equal(turnLength(turn("one", 0, { endedAt: 20_000 }), 0), "under a minute");
    assert.equal(turnLength(turn("one", 0, { endedAt: null }), 12 * minute), "12m");
  });

  it("hands back both names of a renamed file", () => {
    assert.deepEqual(restorePaths(file("new.ts", 0, 0, "old.ts")), ["old.ts", "new.ts"]);
    assert.deepEqual(restorePaths(file("a.ts")), ["a.ts"]);
  });

  it("warns before one file goes back when it changed after the turn, or can't be told", () => {
    const plain = restoreMessage("a.ts", false, false);
    assert.match(plain, /^a\.ts goes back to how it was when the turn started\./);
    assert.doesNotMatch(plain, /later|since/);
    assert.match(restoreMessage("a.ts", false, true), /changed again after the turn ended; those later changes go too/);
    assert.match(restoreMessage("a.ts", false, null), /end has no checkpoint, so any change made to it since then goes too/);
    assert.match(restoreMessage("new.ts", true, false), /created by this turn, so it goes to the Recycle Bin/);
    for (const since of [true, false, null]) {
      assert.match(restoreMessage("a.ts", false, since), /You can undo this/);
    }
  });

  it("counts the turn's files that changed again after it", () => {
    const mine = [file("a"), file("b"), file("new.ts", 0, 0, "old.ts")];
    assert.equal(changedSince(mine, [file("b"), file("z")]), 1);
    assert.equal(changedSince(mine, [file("old.ts")]), 1);
    assert.equal(changedSince(mine, []), 0);
  });
});
