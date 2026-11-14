import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AwayWatch,
  LOG_LIMIT,
  appendLog,
  awaySummary,
  SAID_SETTLE_MS,
  entryPlace,
  logChanges,
  logGroups,
  markSeen,
  markUnreachableSeen,
  panePlaces,
  refreshSaid,
  summaryParts,
  summaryText,
  unseenCount,
  type AgentLogEntry,
  type LogView,
} from "./agentLog.ts";
import { REWAIT_MS } from "./agentNotify.ts";
import type { PaneStatus, Project } from "./types.ts";

function pane(id: string, agentId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    agentId,
    accountId: null,
    resumeAgent: agentId !== null,
    sessionId: null,
    sessionReady: false,
    title: `${id} title`,
    cwd: null,
    ...extra,
  };
}

function projects(panes: Record<string, ReturnType<typeof pane>>): Project[] {
  return [{
    id: "p", name: "keel", path: "/keel", collapsed: false, activeDeckId: "d1",
    decks: [
      { id: "d1", name: "One", tree: null, focused: null, zoomed: null, panes },
      { id: "d2", name: "Two", tree: null, focused: null, zoomed: null, panes: {} },
    ],
  }] as unknown as Project[];
}

const PANES = {
  a: pane("a", "claude"),
  b: pane("b", "codex"),
  shell: pane("shell", null),
  editor: pane("editor", null, { editor: { tabs: [], active: null } }),
};

function view(status: Record<string, PaneStatus>, extra: Partial<LogView> = {}): LogView {
  return { projects: projects(PANES), status, exited: {}, closing: {}, turnStart: {}, ...extra };
}

function entry(paneId: string, kind: AgentLogEntry["kind"], at: number, seen = false): AgentLogEntry {
  return {
    id: `${paneId}-${at}`,
    paneId,
    projectId: "p",
    projectName: "keel",
    deckName: "One",
    deckCount: 2,
    agentId: "claude",
    title: paneId,
    kind,
    at,
    turnMs: null,
    said: null,
    seen,
  };
}

describe("logChanges", () => {
  it("records finishing, failing and asking, with names and the turn's length", () => {
    const before = view({ a: "working", b: "working" }, { turnStart: { a: 1_000, b: 4_000 } });
    const after = view({ a: "done", b: "waiting" }, { turnStart: { a: 1_000, b: 4_000 } });
    const entries = logChanges(before, after, [], 61_000);
    assert.deepEqual(
      entries.map((item) => [item.paneId, item.kind, item.turnMs, item.title, item.deckName, item.deckCount]),
      [
        ["a", "finished", 60_000, "a title", "One", 2],
        ["b", "asked", 57_000, "b title", "One", 2],
      ],
    );
    assert.ok(entries.every((item) => !item.seen && item.said === null && item.at === 61_000));
    assert.notEqual(entries[0]!.id, entries[1]!.id);
  });

  it("carries what the agent last said when Keel follows its conversation", () => {
    const trail = { a: { said: "Which of the two approaches do you want?" } };
    const entries = logChanges(
      view({ a: "working", b: "working" }),
      view({ a: "waiting", b: "done" }, { trail }),
      [],
      5_000,
    );
    assert.deepEqual(
      entries.map((item) => [item.paneId, item.said]),
      [
        ["a", "Which of the two approaches do you want?"],
        ["b", null],
      ],
    );
  });

  it("remembers which conversation an entry was logged in", () => {
    const linked = { ...PANES, b: pane("b", "codex", { sessionId: "codex-chat", sessionReady: true }) };
    const trail = { a: { said: "Done.", sessionId: "claude-chat" } };
    const entries = logChanges(
      { ...view({ a: "working", b: "working" }), projects: projects(linked) },
      { ...view({ a: "done", b: "done" }, { trail }), projects: projects(linked) },
      [],
      5_000,
    );
    assert.deepEqual(entries.map((item) => item.sessionId), ["claude-chat", "codex-chat"]);
  });

  it("reads the turn start from either reading, since the tracker clears it a write later", () => {
    const before = view({ a: "working" }, { turnStart: { a: 1_000 } });
    const after = view({ a: "failed" }, { turnStart: {} });
    assert.equal(logChanges(before, after, [], 3_000)[0]?.turnMs, 2_000);
    assert.equal(logChanges(view({ a: "idle" }), view({ a: "waiting" }), [], 3_000)[0]?.turnMs, null);
  });

  it("a question from the agent you are looking at is not news; its exit still is", () => {
    assert.deepEqual(logChanges(view({ a: "working" }), view({ a: "waiting" }), [], 1, "a"), []);
    assert.equal(logChanges(view({ b: "working" }), view({ b: "waiting" }), [], 1, "a").length, 1);
    const died = logChanges(view({}), view({}, { exited: { a: true } }), [], 1, "a");
    assert.deepEqual(died.map((item) => item.kind), ["exited"]);
  });

  it("ignores states that need nothing, unchanged states, and editors", () => {
    assert.deepEqual(logChanges(view({ a: "idle" }), view({ a: "working" }), [], 1), []);
    assert.deepEqual(logChanges(view({ a: "done" }), view({ a: "done" }), [], 1), []);
    assert.deepEqual(logChanges(view({ a: "done" }), view({ a: "idle" }), [], 1), []);
    assert.deepEqual(logChanges(view({ editor: "idle" }), view({ editor: "done" }), [], 1), []);
  });

  it("folds a wait that flickers back within the chime's window into the one already logged", () => {
    const log = [entry("a", "asked", 10_000)];
    assert.deepEqual(logChanges(view({ a: "working" }), view({ a: "waiting" }), log, 10_000 + REWAIT_MS - 1), []);
    assert.equal(logChanges(view({ a: "working" }), view({ a: "waiting" }), log, 10_000 + REWAIT_MS).length, 1);
    // Something else happened in between: a new question.
    const moved = [...log, entry("a", "finished", 11_000)];
    assert.equal(logChanges(view({ a: "done" }), view({ a: "waiting" }), moved, 12_000).length, 1);
  });

  it("records an agent whose shell exited, or whose CLI quit back to a shell, as it was named", () => {
    const quit = projects({
      ...PANES,
      a: pane("a", null, { title: "Shell", resumeAgent: false }),
    });
    const entries = logChanges(
      view({ a: "working" }, { turnStart: { a: 0 } }),
      { ...view({ a: "idle" }), projects: quit },
      [],
      5_000,
    );
    assert.deepEqual(entries.map((item) => [item.kind, item.agentId, item.title, item.turnMs]), [
      ["exited", "claude", "a title", 5_000],
    ]);

    const died = logChanges(view({ b: "idle" }), view({ b: "idle" }, { exited: { b: true } }), [], 1);
    assert.deepEqual(died.map((item) => [item.paneId, item.kind]), [["b", "exited"]]);
  });

  it("says nothing about plain shells exiting, panes being closed, or a dead pane dying again", () => {
    assert.deepEqual(logChanges(view({}), view({}, { exited: { shell: true } }), [], 1), []);
    assert.deepEqual(
      logChanges(view({}), view({}, { exited: { a: true }, closing: { a: true } }), [], 1),
      [],
    );
    const removed = { ...view({}), projects: projects({ b: PANES.b }) };
    assert.deepEqual(logChanges(view({}), removed, [], 1), []);
    assert.deepEqual(logChanges(view({}, { exited: { a: true } }), view({}, { exited: { a: true } }), [], 1), []);
  });

  it("logs nothing for a parked project's panes: parking stops them on purpose", () => {
    const parked = (log: LogView): LogView => ({
      ...log,
      projects: log.projects.map((item) => ({ ...item, parked: { at: 1 } })),
    });
    const before = view({ a: "working", b: "working" });
    assert.deepEqual(logChanges(before, parked(view({ a: "done", b: "waiting" })), [], 1), []);
    assert.deepEqual(logChanges(before, parked(view({}, { exited: { a: true } })), [], 1), []);
    // Waking it ends nothing either.
    assert.deepEqual(logChanges(parked(view({}, { exited: { a: true } })), view({}), [], 1), []);
  });
});

describe("the log", () => {
  it("keeps the newest entries", () => {
    const many = Array.from({ length: LOG_LIMIT }, (_, index) => entry("a", "finished", index));
    const next = appendLog(many, [entry("b", "failed", 9_999)]);
    assert.equal(next.length, LOG_LIMIT);
    assert.equal(next[0]!.at, 1);
    assert.equal(next.at(-1)!.paneId, "b");
  });

  it("visiting a pane marks its entries seen, and nothing else", () => {
    const log = [entry("a", "asked", 1), entry("b", "finished", 2), entry("a", "finished", 3)];
    const seen = markSeen(log, "a");
    assert.deepEqual(seen.map((item) => item.seen), [true, false, true]);
    assert.equal(unseenCount(seen), 1);
    // Nothing to mark: the same array, so the store is not written.
    assert.equal(markSeen(seen, "a"), seen);
    assert.equal(markSeen(seen, "nobody"), seen);
  });

  it("groups newest first, split where you last went away", () => {
    const log = [entry("a", "finished", 1), entry("b", "failed", 5), entry("a", "asked", 9)];
    assert.deepEqual(
      logGroups(log, 5).map((group) => [group.title, group.entries.map((item) => item.at)]),
      [
        ["Since you were last here", [9, 5]],
        ["Earlier", [1]],
      ],
    );
    assert.deepEqual(logGroups(log, 100).map((group) => group.title), ["Earlier"]);
    assert.deepEqual(
      logGroups(log, null).map((group) => [group.title, group.entries.length]),
      [["Since Keel started", 3]],
    );
    assert.deepEqual(logGroups([], null), []);
  });

  it("entries of a pane that closed or was parked count as seen, and say which", () => {
    const parked = { ...projects({ c: pane("c", "claude") })[0]!, id: "q", parked: { at: 1 } };
    const open = projects({ a: pane("a", "claude") });
    const all = [...open, parked] as unknown as Project[];
    const log = [entry("a", "finished", 1), entry("c", "asked", 2), entry("gone", "failed", 3)];
    const marked = markUnreachableSeen(log, all);
    assert.deepEqual(marked.map((item) => item.seen), [false, true, true]);
    assert.equal(unseenCount(marked), 1);
    assert.equal(markUnreachableSeen(marked, all), marked);
    const places = panePlaces(all);
    assert.deepEqual(
      ["a", "c", "gone"].map((paneId) => entryPlace(places, paneId)),
      ["open", "parked", "closed"],
    );
  });

  it("an entry takes the line the trail reads a moment after the turn ended", () => {
    const logged = { ...entry("a", "finished", 10_000), said: "Let me run the tests", sessionId: "chat-1" };
    const log = [logged, { ...entry("b", "finished", 10_000), sessionId: "chat-1" }];
    const later = refreshSaid(log, "a", { sessionId: "chat-1", said: "All 42 pass" }, 11_000, "done");
    assert.deepEqual(later.map((item) => item.said), ["All 42 pass", null]);
    // Too late, another conversation, a new turn under way, or nothing said: left alone.
    const update = { sessionId: "chat-1", said: "All 42 pass" };
    assert.equal(refreshSaid(log, "a", update, 10_000 + SAID_SETTLE_MS + 1, "done"), log);
    assert.equal(refreshSaid(log, "a", { ...update, sessionId: "chat-2" }, 11_000, "done"), log);
    assert.equal(refreshSaid(log, "a", update, 11_000, "working"), log);
    assert.equal(refreshSaid(log, "a", { ...update, said: null }, 11_000, "idle"), log);
    assert.equal(refreshSaid(later, "a", update, 11_500, "idle"), later);
  });
});

describe("while you were away", () => {
  const log = [
    entry("before", "finished", 50),
    entry("a", "asked", 100),
    entry("a", "finished", 150),
    entry("b", "failed", 120),
    entry("c", "asked", 130),
    entry("d", "asked", 140),
    entry("e", "exited", 160),
    entry("after", "finished", 999),
  ];

  it("counts one outcome per agent, the last, and only questions still open", () => {
    const summary = awaySummary(log, 100, 200, (paneId) => paneId === "c");
    assert.deepEqual(summary, { from: 100, to: 200, waiting: 1, failed: 1, finished: 1, exited: 1 });
  });

  it("is nothing when nothing worth saying happened", () => {
    assert.equal(awaySummary(log, 300, 400, () => true), null);
    assert.equal(awaySummary([entry("c", "asked", 130)], 100, 200, () => false), null);
  });

  it("says it most urgent first, in the island's voice", () => {
    const summary = { from: 0, to: 1, waiting: 2, failed: 1, finished: 5, exited: 0 };
    assert.deepEqual(summaryParts(summary).map((part) => part.kind), ["waiting", "failed", "finished"]);
    assert.equal(summaryText(summary), "While you were away: 2 need you, 1 failed, 5 finished");
    assert.equal(
      summaryText({ from: 0, to: 1, waiting: 1, failed: 0, finished: 0, exited: 3 }),
      "While you were away: 1 needs you, 3 exited",
    );
  });
});

describe("AwayWatch", () => {
  it("an away counts once no Keel window has had the keyboard for long enough", () => {
    const watch = new AwayWatch(30_000);
    watch.start(["main"], 0);
    assert.equal(watch.focus("main", false, 1_000), null);
    assert.equal(watch.here, false);
    assert.deepEqual(watch.focus("main", true, 31_000), { from: 1_000, to: 31_000 });
    assert.equal(watch.here, true);
  });

  it("a short look elsewhere is not an away", () => {
    const watch = new AwayWatch(30_000);
    watch.start(["main"], 0);
    watch.focus("main", false, 1_000);
    assert.equal(watch.focus("main", true, 30_999), null);
  });

  it("moving between Keel's own windows is never an away, however long you stay", () => {
    const watch = new AwayWatch(30_000);
    watch.start(["main"], 0);
    watch.focus("screen-1", true, 1_000);
    watch.focus("main", false, 1_001);
    assert.equal(watch.focus("board", true, 90_000), null);
    watch.focus("screen-1", false, 90_001);
    watch.focus("board", false, 90_002);
    assert.deepEqual(watch.focus("main", true, 200_000), { from: 90_002, to: 200_000 });
  });

  it("starting in the background counts from the start", () => {
    const watch = new AwayWatch(30_000);
    watch.start([], 5);
    assert.deepEqual(watch.focus("main", true, 40_000), { from: 5, to: 40_000 });
  });

  it("repeated reports of the same focus change nothing", () => {
    const watch = new AwayWatch(30_000);
    watch.start(["main"], 0);
    assert.equal(watch.focus("main", true, 1), null);
    watch.focus("main", false, 2);
    assert.equal(watch.focus("main", false, 3), null);
    assert.deepEqual(watch.focus("main", true, 40_000), { from: 2, to: 40_000 });
  });
});
