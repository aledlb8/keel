import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLOSED_KEPT,
  besideOf,
  closeDeckWarning,
  closePaneWarning,
  closedPaneOf,
  freshAgents,
  keepProjects,
  paneFromClosed,
  placeReopened,
  pushClosed,
  readClosed,
  renameLeaves,
  restoreTarget,
  type ClosedDeckEntry,
  type ClosedEntry,
  type ClosedPane,
  type ClosedPaneEntry,
} from "./closedPanes.ts";
import { gridOf, listPanes } from "./tree.ts";
import type { Pane, Project } from "./types.ts";

function pane(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: `Pane ${id}`,
    cwd: null,
    ...extra,
  };
}

function closed(extra: Partial<ClosedPane> = {}): ClosedPane {
  return {
    agentId: "claude",
    accountId: null,
    sessionId: null,
    title: "Claude Code",
    cwd: null,
    ...extra,
  };
}

function paneEntry(id: string, extra: Partial<ClosedPaneEntry> = {}): ClosedPaneEntry {
  return {
    kind: "pane",
    id: `pane:${id}`,
    projectId: "web",
    deckId: "deck",
    deckName: "Deck 1",
    closedAt: 1,
    pane: closed(),
    ...extra,
  };
}

function deckEntry(id: string, panes: Record<string, ClosedPane>): ClosedDeckEntry {
  return {
    kind: "deck",
    id: `deck:${id}`,
    projectId: "web",
    deckId: id,
    deckName: "Deck 2",
    closedAt: 1,
    panes,
    tree: gridOf(Object.keys(panes)),
  };
}

function project(id: string, deckIds: string[]): Project {
  return {
    id,
    name: id,
    path: `/code/${id}`,
    collapsed: false,
    activeDeckId: deckIds[0] ?? null,
    decks: deckIds.map((deckId) => ({
      id: deckId,
      name: deckId,
      tree: null,
      panes: {},
      zoomed: null,
      focused: null,
    })),
  };
}

describe("closedPaneOf", () => {
  it("keeps a captured conversation and drops one that was never captured", () => {
    assert.equal(
      closedPaneOf(pane("a", { sessionId: "abc-123", sessionReady: true }))?.sessionId,
      "abc-123",
    );
    assert.equal(
      closedPaneOf(pane("a", { sessionId: "abc-123", sessionReady: false }))?.sessionId,
      null,
    );
  });

  it("keeps an editor's tabs and nothing to run", () => {
    const editor = {
      tabs: [{ kind: "file" as const, rel: "src/a.ts", staged: false }],
      active: "file:src/a.ts",
    };
    const kept = closedPaneOf(pane("e", { agentId: null, editor, title: "a.ts" }));
    assert.deepEqual(kept?.editor, editor);
    assert.equal(kept?.agentId, null);
  });

  it("has nothing to keep of an editor with no tabs left", () => {
    assert.equal(closedPaneOf(pane("e", { editor: { tabs: [], active: null } })), null);
  });
});

describe("pushClosed", () => {
  it("puts the newest first", () => {
    const list = pushClosed(pushClosed([], paneEntry("a")), paneEntry("b"));
    assert.deepEqual(list.map((entry) => entry.id), ["pane:b", "pane:a"]);
  });

  it("keeps at most fifteen, a deck counting once", () => {
    let list: ClosedEntry[] = [];
    for (let index = 0; index < CLOSED_KEPT + 4; index += 1) {
      list = pushClosed(list, paneEntry(String(index)));
    }
    list = pushClosed(list, deckEntry("d", { x: closed(), y: closed() }));
    assert.equal(list.length, CLOSED_KEPT);
    assert.equal(list[0]?.id, "deck:d");
    assert.equal(list[list.length - 1]?.id, `pane:${CLOSED_KEPT + 4 - (CLOSED_KEPT - 1)}`);
  });

  it("lists a conversation once, keeping the latest close", () => {
    const first = paneEntry("a", { pane: closed({ sessionId: "s1" }) });
    const again = paneEntry("b", { pane: closed({ sessionId: "s1" }) });
    const other = paneEntry("c", { pane: closed({ sessionId: "s1", agentId: "codex" }) });
    const list = pushClosed(pushClosed(pushClosed([], first), other), again);
    assert.deepEqual(list.map((entry) => entry.id), ["pane:b", "pane:c"]);
  });

  it("takes the conversation out of an older deck, and the deck once it is empty", () => {
    const deck = deckEntry("d", {
      x: closed({ sessionId: "s1" }),
      y: closed({ sessionId: "s2" }),
    });
    const trimmed = pushClosed([deck], paneEntry("a", { pane: closed({ sessionId: "s1" }) }));
    assert.deepEqual(
      Object.keys((trimmed[1] as ClosedDeckEntry).panes),
      ["y"],
    );
    assert.deepEqual(listPanes((trimmed[1] as ClosedDeckEntry).tree), ["y"]);
    const emptied = pushClosed(
      trimmed,
      paneEntry("b", { pane: closed({ sessionId: "s2" }) }),
    );
    assert.deepEqual(emptied.map((entry) => entry.id), ["pane:b", "pane:a"]);
  });

  it("never merges panes that had no conversation", () => {
    const list = pushClosed(pushClosed([], paneEntry("a")), paneEntry("b"));
    assert.equal(list.length, 2);
  });
});

describe("restoreTarget", () => {
  const projects = [project("web", ["deck", "other"])];

  it("goes back to its own deck while that deck is there", () => {
    assert.deepEqual(restoreTarget(paneEntry("a"), projects), {
      projectId: "web",
      deckId: "deck",
      newDeck: false,
    });
  });

  it("falls back to the deck on screen when its deck is gone", () => {
    assert.deepEqual(restoreTarget(paneEntry("a", { deckId: "gone" }), projects), {
      projectId: "web",
      deckId: null,
      newDeck: false,
    });
  });

  it("brings a deck back as a new deck", () => {
    assert.deepEqual(restoreTarget(deckEntry("deck", { x: closed() }), projects), {
      projectId: "web",
      deckId: null,
      newDeck: true,
    });
  });

  it("has nowhere to go once the project is gone", () => {
    assert.equal(restoreTarget(paneEntry("a", { projectId: "api" }), projects), null);
  });
});

describe("keepProjects", () => {
  it("drops entries of projects that are gone", () => {
    const list = [paneEntry("a"), paneEntry("b", { projectId: "api" })];
    assert.deepEqual(
      keepProjects(list, new Set(["web"])).map((entry) => entry.id),
      ["pane:a"],
    );
  });
});

describe("paneFromClosed", () => {
  it("resumes a captured conversation", () => {
    const live = paneFromClosed(closed({ sessionId: "s1", titleLocked: true }), "new", new Set());
    assert.equal(live.id, "new");
    assert.equal(live.resumeAgent, true);
    assert.equal(live.sessionId, "s1");
    assert.equal(live.sessionReady, true);
    assert.equal(live.titleLocked, true);
  });

  it("starts the agent fresh when nothing was captured", () => {
    const live = paneFromClosed(closed(), "new", new Set());
    assert.equal(live.resumeAgent, true);
    assert.equal(live.sessionReady, false);
    assert.equal(freshAgents(paneEntry("a")), 1);
    assert.equal(freshAgents(paneEntry("b", { pane: closed({ sessionId: "s" }) })), 0);
  });

  it("drops a profile that no longer exists", () => {
    assert.equal(
      paneFromClosed(closed({ accountId: "acc" }), "n", new Set()).accountId,
      null,
    );
    assert.equal(
      paneFromClosed(closed({ accountId: "acc" }), "n", new Set(["acc"])).accountId,
      "acc",
    );
  });

  it("brings a shell back as a shell", () => {
    const live = paneFromClosed(closed({ agentId: null, title: "Shell" }), "n", new Set());
    assert.equal(live.resumeAgent, false);
    assert.equal(freshAgents(paneEntry("s", { pane: closed({ agentId: null }) })), 0);
  });
});

describe("placing a reopened pane", () => {
  it("goes back on the side of the pane it sat beside", () => {
    const tree = gridOf(["a", "b"])!;
    const beside = besideOf(tree, "a");
    assert.deepEqual(beside, { paneId: "b", direction: "row", before: true });
    const after = besideOf(tree, "b");
    assert.deepEqual(after, { paneId: "a", direction: "row", before: false });
    assert.deepEqual(listPanes(placeReopened({ kind: "pane", id: "b" }, "n", beside!)), [
      "n",
      "b",
    ]);
    assert.deepEqual(listPanes(placeReopened({ kind: "pane", id: "a" }, "n", after!)), [
      "a",
      "n",
    ]);
  });

  it("joins the deck like a new terminal when its neighbour is gone", () => {
    const tree = gridOf(["x", "y"]);
    assert.deepEqual(
      listPanes(placeReopened(tree, "n", { paneId: "gone", direction: "row", before: false })),
      ["x", "y", "n"],
    );
    assert.deepEqual(placeReopened(null, "n", undefined), { kind: "pane", id: "n" });
  });

  it("renames a closed deck's leaves, keeping its shape", () => {
    const tree = gridOf(["a", "b", "c"]);
    const renamed = renameLeaves(tree, new Map([["a", "1"], ["b", "2"], ["c", "3"]]));
    assert.deepEqual(listPanes(renamed), ["1", "2", "3"]);
    assert.equal(renameLeaves(tree, new Map([["a", "1"]])), null);
  });
});

describe("close warnings", () => {
  it("promises the conversation back only when it was captured", () => {
    assert.match(
      closePaneWarning(pane("a", { sessionId: "s1", sessionReady: true }), "Ctrl+Shift+T"),
      /Reopen it with Ctrl\+Shift\+T to pick up the conversation/,
    );
    assert.match(
      closePaneWarning(pane("a"), "Ctrl+Shift+T"),
      /wasn't captured, so reopening it starts a new one/,
    );
    assert.match(
      closePaneWarning(pane("a", { sessionId: "s1", sessionReady: true }), ""),
      /from Recently closed in Go to/,
    );
  });

  it("asks before a deck with agents running closes, and only then", () => {
    const panes = [
      pane("a", { sessionId: "s1", sessionReady: true }),
      pane("b"),
      pane("c", { agentId: null }),
    ];
    assert.equal(
      closeDeckWarning("Deck 2", panes, {}, "Ctrl+Shift+T"),
      "Closing Deck 2 stops 2 agents. Reopen it with Ctrl+Shift+T; 1 of them will start a new conversation.",
    );
    assert.equal(closeDeckWarning("Deck 2", panes, { a: true, b: true }, "Ctrl+Shift+T"), null);
    assert.equal(closeDeckWarning("Deck 2", [pane("c", { agentId: null })], {}, ""), null);
    assert.match(
      closeDeckWarning("Deck 2", [panes[0]!], {}, "Ctrl+Shift+T") ?? "",
      /stops 1 agent\. Reopen it with Ctrl\+Shift\+T to pick up their conversations/,
    );
  });
});

describe("readClosed", () => {
  it("loads what it can and drops the rest", () => {
    const raw = [
      paneEntry("a", { pane: closed({ sessionId: "s1" }), beside: { paneId: "b", direction: "row", before: true } }),
      paneEntry("gone", { projectId: "api" }),
      { kind: "pane", id: "pane:bad", projectId: "web", deckId: "deck" },
      deckEntry("d", { x: closed(), y: closed() }),
      { ...deckEntry("broken", { x: closed() }), tree: { kind: "pane", id: "nope" } },
      "nonsense",
      paneEntry("a"),
    ];
    const list = readClosed(JSON.parse(JSON.stringify(raw)), new Set(["web"]));
    assert.deepEqual(list.map((entry) => entry.id), ["pane:a", "deck:d", "deck:broken"]);
    assert.equal((list[0] as ClosedPaneEntry).pane.sessionId, "s1");
    assert.deepEqual((list[0] as ClosedPaneEntry).beside, {
      paneId: "b",
      direction: "row",
      before: true,
    });
    // A tree that no longer names its panes is rebuilt from them.
    assert.deepEqual(listPanes((list[2] as ClosedDeckEntry).tree), ["x"]);
  });

  it("loads nothing from an older file without the field", () => {
    assert.deepEqual(readClosed(undefined, new Set(["web"])), []);
    assert.deepEqual(readClosed({}, new Set(["web"])), []);
  });

  it("brings a turn's diff back as a turn's diff, or not at all", () => {
    const start = "a".repeat(40);
    const end = "b".repeat(40);
    const editor = closedPaneOf(
      pane("ed", {
        agentId: null,
        editor: {
          tabs: [
            { kind: "diff", rel: "new.ts", staged: false, base: start, rev: end, origPath: "old.ts" },
            { kind: "diff", rel: "a.ts", staged: false, base: start },
            { kind: "file", rel: "a.ts", staged: false },
          ],
          active: null,
        },
      }),
    )!;
    const broken = closed({
      agentId: null,
      editor: {
        tabs: [
          { kind: "diff", rel: "b.ts", staged: false, base: "--output=x", rev: end },
          { kind: "file", rel: "b.ts", staged: false },
        ],
        active: null,
      },
    });
    const raw = JSON.parse(JSON.stringify([paneEntry("ed", { pane: editor }), paneEntry("broken", { pane: broken })]));
    const [kept, dropped] = readClosed(raw, new Set(["web"])) as ClosedPaneEntry[];
    // Its start, its end and the name it was renamed from all survive a
    // restart; without `base` the end would read as a commit of everything.
    assert.deepEqual(kept?.pane.editor?.tabs, [
      { kind: "diff", rel: "new.ts", staged: false, rev: end, base: start, origPath: "old.ts" },
      { kind: "diff", rel: "a.ts", staged: false, base: start },
      { kind: "file", rel: "a.ts", staged: false },
    ]);
    assert.deepEqual(dropped?.pane.editor?.tabs, [{ kind: "file", rel: "b.ts", staged: false }]);
  });
});
