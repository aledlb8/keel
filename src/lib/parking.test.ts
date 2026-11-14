import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeWorkspace } from "./assistantView.ts";
import { boardGroups } from "./board.ts";
import { paneRefs, waitingPanes, workingPanes } from "./island.ts";
import {
  AUTO_PARK_AFTER_MS,
  asleepView,
  atLaunch,
  autoParkIds,
  balanceKept,
  isAwakePane,
  leftAsleepNote,
  parkWarning,
  parkedCounts,
  parkedSummary,
  pruneTree,
  withParking,
} from "./parking.ts";
import { listPanes } from "./tree.ts";
import type { LayoutNode, Pane, Project } from "./types.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 14, 12);

function agent(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: `chat-${id}`,
    sessionReady: true,
    title: `Agent ${id}`,
    cwd: null,
    ...extra,
  };
}

function shell(id: string): Pane {
  return agent(id, { agentId: null, resumeAgent: false, sessionId: null, sessionReady: false, title: "Shell" });
}

function editor(id: string): Pane {
  return {
    ...shell(id),
    title: "a.ts",
    editor: { tabs: [{ kind: "file", rel: "a.ts", staged: false }], active: "file:a.ts" },
  };
}

function project(id: string, panes: Pane[], extra: Partial<Project> = {}): Project {
  const ids = panes.map((pane) => pane.id);
  const tree: LayoutNode | null =
    ids.length === 0
      ? null
      : ids.length === 1
        ? { kind: "pane", id: ids[0]! }
        : {
            kind: "split",
            id: `split-${id}`,
            direction: "row",
            children: ids.map((pane) => ({ kind: "pane", id: pane })),
            sizes: ids.map(() => 1 / ids.length),
          };
  return {
    id,
    name: id,
    path: `/code/${id}`,
    collapsed: false,
    activeDeckId: `${id}-deck`,
    decks: [
      {
        id: `${id}-deck`,
        name: "Deck 1",
        tree,
        panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
        focused: ids[0] ?? null,
        zoomed: null,
      },
    ],
    ...extra,
  };
}

const parked = { parked: { at: NOW - DAY } } as const;

describe("isAwakePane", () => {
  const projects = [
    project("web", [agent("a"), editor("e")]),
    project("api", [agent("b")], parked),
  ];

  it("is true only for a terminal in a project that is not parked", () => {
    assert.equal(isAwakePane(projects, "a"), true);
    assert.equal(isAwakePane(projects, "b"), false);
    assert.equal(isAwakePane(projects, "e"), false);
    assert.equal(isAwakePane(projects, "nowhere"), false);
  });
});

describe("what acts on running terminals leaves parked panes out", () => {
  const projects = [project("web", [agent("a")]), project("api", [agent("b"), agent("c")], parked)];
  // A status left over from before parking must still not surface.
  const status = { a: "waiting", b: "waiting", c: "working" } as const;

  it("lists, waits on and counts only awake panes", () => {
    assert.deepEqual(paneRefs(projects).map((ref) => ref.paneId), ["a"]);
    assert.deepEqual(waitingPanes(projects, status, {}, null).map((ref) => ref.paneId), ["a"]);
    assert.deepEqual(workingPanes(projects, status), []);
  });

  it("keeps them off the board", () => {
    const rows = boardGroups(projects, status, {}, {}, []).flatMap((group) => group.rows);
    assert.deepEqual(rows.map((row) => row.paneId), ["a"]);
  });
});

describe("what the Telegram agent is told", () => {
  it("sees a parked project as parked, with no pane it could act on", () => {
    const text = describeWorkspace({
      agents: [],
      projects: [project("web", [agent("a")]), project("api", [agent("b"), shell("s")], parked)],
      workspaces: [],
      activeProjectId: "web",
      status: {},
      exited: {},
      delegated: new Set(),
      handed: new Set(),
    });
    assert.match(text, /Project "api" — \/code\/api \(parked\)/);
    assert.match(text, /Parked: 2 terminals, 1 of them an agent\. None of them runs until the user wakes the project\./);
    assert.match(text, /- a: /);
    assert.doesNotMatch(text, /- b: /);
  });
});

describe("autoParkIds", () => {
  const old = NOW - AUTO_PARK_AFTER_MS;

  it("parks a project whose recorded last visit is 14 days old or more", () => {
    const projects = [
      project("stale", [agent("a")], { openedAt: old }),
      project("older", [agent("b")], { openedAt: old - 30 * DAY }),
      project("recent", [agent("c")], { openedAt: old + 1 }),
    ];
    assert.deepEqual(autoParkIds(projects, { now: NOW, activeProjectId: null }), ["stale", "older"]);
  });

  it("never parks a project whose last visit was never recorded", () => {
    const projects = [project("unknown", [agent("a")])];
    assert.deepEqual(autoParkIds(projects, { now: NOW, activeProjectId: null }), []);
  });

  it("never parks the project in front at quit, or one with a window of its own", () => {
    const projects = [
      project("front", [agent("a")], { openedAt: old - DAY }),
      project("windowed", [agent("b")], { openedAt: old - DAY }),
    ];
    assert.deepEqual(
      autoParkIds(projects, { now: NOW, activeProjectId: "front", onScreen: new Set(["windowed"]) }),
      [],
    );
  });

  it("leaves out projects already parked, with nothing to start, or stamped in the future", () => {
    const projects = [
      project("asleep", [agent("a")], { openedAt: old - DAY, ...parked }),
      project("empty", [], { openedAt: old - DAY }),
      project("editors", [editor("e")], { openedAt: old - DAY }),
      project("skewed", [agent("b")], { openedAt: NOW + DAY }),
    ];
    assert.deepEqual(autoParkIds(projects, { now: NOW, activeProjectId: null }), []);
  });
});

describe("atLaunch", () => {
  it("stamps an older file's projects with now and parks none of them", () => {
    const projects = [project("web", [agent("a")]), project("api", [agent("b")])];
    const launch = atLaunch(projects, { now: NOW, activeProjectId: "web" });
    assert.deepEqual(launch.parked, []);
    for (const item of launch.projects) {
      assert.equal(item.openedAt, NOW);
      assert.equal(item.parked, undefined);
    }
  });

  it("parks the stale ones, marked as left asleep, and keeps recorded times", () => {
    const stale = NOW - 20 * DAY;
    const projects = [
      project("web", [agent("a")], { openedAt: NOW - DAY }),
      project("api", [agent("b")], { openedAt: stale }),
    ];
    const launch = atLaunch(projects, { now: NOW, activeProjectId: "web" });
    assert.deepEqual(launch.parked, ["api"]);
    const api = launch.projects.find((item) => item.id === "api")!;
    assert.deepEqual(api.parked, { at: NOW, auto: true });
    assert.equal(api.openedAt, stale);
    assert.equal(launch.projects[0]!.parked, undefined);
  });
});

describe("parkWarning", () => {
  it("asks nothing when nothing in the project runs", () => {
    const item = project("web", [agent("a"), editor("e")]);
    assert.equal(parkWarning(item, { a: true }), null);
    assert.equal(parkWarning(project("empty", []), {}), null);
  });

  it("promises the conversations back when Keel has them", () => {
    const item = project("web", [agent("a"), agent("b"), shell("s")]);
    assert.equal(
      parkWarning(item, {}),
      "Parking web stops 2 agents and 1 shell. Their conversations resume when you wake it.",
    );
  });

  it("names every agent whose conversation was never captured", () => {
    const item = project("web", [
      agent("a"),
      agent("b", { sessionReady: false, title: "Fix the login" }),
      agent("c", { sessionId: null, sessionReady: false, title: "Write docs" }),
    ]);
    assert.equal(
      parkWarning(item, {}),
      "Parking web stops 3 agents. Their conversations resume when you wake it, except Fix the login and Write docs: theirs were never captured, so they start new ones.",
    );
    const one = project("api", [agent("x", { sessionReady: false, title: "Refactor" })]);
    assert.equal(
      parkWarning(one, {}),
      "Parking api stops 1 agent. Refactor's conversation was never captured, so it starts a new one when you wake it.",
    );
  });

  it("only counts what is still running", () => {
    const item = project("web", [shell("s"), agent("a")]);
    assert.equal(
      parkWarning(item, { a: true }),
      "Parking web stops 1 terminal. It starts again when you wake it.",
    );
  });
});

describe("parkedSummary", () => {
  it("says what is asleep and where", () => {
    const item = project("web", [agent("a"), agent("b", { sessionReady: false }), shell("s"), editor("e")]);
    const counts = parkedCounts(item);
    assert.deepEqual(counts, { terminals: 3, agents: 2, decks: 1, fresh: 1 });
    assert.equal(parkedSummary(counts), "3 terminals, 2 of them agents.");
    assert.equal(parkedSummary({ terminals: 4, agents: 1, decks: 2, fresh: 0 }), "4 terminals in 2 decks, 1 of them an agent.");
    assert.equal(parkedSummary({ terminals: 1, agents: 1, decks: 1, fresh: 0 }), "1 terminal, an agent.");
    assert.equal(parkedSummary({ terminals: 0, agents: 0, decks: 0, fresh: 0 }), "There are no terminals in it.");
  });
});

describe("leftAsleepNote", () => {
  it("names what the launch left asleep and how to wake it", () => {
    assert.equal(leftAsleepNote([]), null);
    assert.equal(leftAsleepNote(["api"])?.title, "Left api asleep");
    const many = leftAsleepNote(["api", "docs", "site", "infra"]);
    assert.equal(many?.title, "Left 4 projects asleep");
    assert.match(many?.description ?? "", /^api, docs, site and 1 more hadn't been opened in 14 days/);
    assert.match(many?.description ?? "", /press Enter to wake it\.$/);
  });
});

describe("withParking", () => {
  it("adds nothing to a project saved before parking existed", () => {
    const item = project("web", [agent("a")]);
    assert.deepEqual(withParking(item), item);
    assert.ok(!("parked" in withParking(item)));
    assert.ok(!("openedAt" in withParking(item)));
  });

  it("keeps sound fields and drops broken ones", () => {
    const good = withParking(project("web", [], { parked: { at: 5, auto: true }, openedAt: 7 }));
    assert.deepEqual(good.parked, { at: 5, auto: true });
    assert.equal(good.openedAt, 7);
    const bad = withParking({
      ...project("web", []),
      parked: true as unknown as Project["parked"],
      openedAt: "yesterday" as unknown as number,
    });
    assert.ok(!("parked" in bad));
    assert.ok(!("openedAt" in bad));
  });
});

describe("asleepView", () => {
  it("is the same list when nothing is parked", () => {
    const projects = [project("web", [agent("a")])];
    assert.equal(asleepView(projects), projects);
  });

  it("keeps a parked project's editors and takes its terminals out", () => {
    const projects = [
      project("web", [agent("a")]),
      project("api", [agent("b"), editor("e"), shell("s")], parked),
    ];
    const view = asleepView(projects);
    assert.equal(view[0], projects[0]);
    const deck = view[1]!.decks[0]!;
    assert.deepEqual(Object.keys(deck.panes), ["e"]);
    assert.deepEqual(listPanes(deck.tree), ["e"]);
    assert.equal(deck.focused, "e");
    // The kept project itself is untouched.
    assert.deepEqual(Object.keys(projects[1]!.decks[0]!.panes), ["b", "e", "s"]);
  });
});

describe("pruneTree", () => {
  const tree: LayoutNode = {
    kind: "split",
    id: "outer",
    direction: "row",
    children: [
      {
        kind: "split",
        id: "left",
        direction: "column",
        children: [
          { kind: "pane", id: "e1" },
          { kind: "pane", id: "e2" },
        ],
        sizes: [0.5, 0.5],
      },
      { kind: "pane", id: "t1" },
      { kind: "pane", id: "e3" },
    ],
    sizes: [0.5, 0.25, 0.25],
  };

  it("keeps untouched splits as they are and renames ones that lost a child", () => {
    const pruned = pruneTree(tree, (id) => id.startsWith("e"));
    assert.ok(pruned && pruned.kind === "split");
    assert.equal(pruned.id, "outer~asleep");
    assert.deepEqual(pruned.sizes.map((size) => Math.round(size * 100)), [67, 33]);
    assert.equal(pruned.children[0], tree.children[0]);
    assert.deepEqual(listPanes(pruned), ["e1", "e2", "e3"]);
  });

  it("collapses to the one leaf left, or to nothing", () => {
    assert.deepEqual(pruneTree(tree, (id) => id === "e3"), { kind: "pane", id: "e3" });
    assert.equal(pruneTree(tree, () => false), null);
    assert.equal(pruneTree(tree, () => true), tree);
  });
});

describe("balanceKept", () => {
  const tree: LayoutNode = {
    kind: "split",
    id: "outer",
    direction: "row",
    children: [
      { kind: "pane", id: "t1" },
      { kind: "pane", id: "e1" },
      {
        kind: "split",
        id: "right",
        direction: "column",
        children: [
          { kind: "pane", id: "e2" },
          { kind: "pane", id: "e3" },
          { kind: "pane", id: "t2" },
        ],
        sizes: [0.6, 0.1, 0.3],
      },
    ],
    sizes: [0.5, 0.4, 0.1],
  };
  const editor = (id: string) => id.startsWith("e");
  const percent = (sizes: number[]) => sizes.map((size) => Math.round(size * 100));

  it("evens out what is drawn and leaves what is hidden where it was", () => {
    const even = balanceKept(tree, editor);
    assert.ok(even.kind === "split");
    // t1 keeps its half; e1 and the right column share the rest equally.
    assert.deepEqual(percent(even.sizes), [50, 25, 25]);
    const right = even.children[2]!;
    assert.ok(right.kind === "split");
    assert.deepEqual(percent(right.sizes), [35, 35, 30]);
    // As drawn, that is every split evened out.
    const drawn = pruneTree(even, editor);
    assert.ok(drawn?.kind === "split");
    assert.deepEqual(percent(drawn.sizes), [50, 50]);
    const column = drawn.children[1]!;
    assert.ok(column.kind === "split");
    assert.deepEqual(percent(column.sizes), [50, 50]);
  });

  it("is plain balancing when everything is drawn, and changes nothing when nothing is", () => {
    const all = balanceKept(tree, () => true);
    assert.ok(all.kind === "split");
    assert.deepEqual(percent(all.sizes), [33, 33, 33]);
    assert.deepEqual(balanceKept(tree, () => false), tree);
  });
});
