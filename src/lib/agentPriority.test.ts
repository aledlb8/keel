import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { paneInFront, priorityRequest, type FocusView } from "./agentPriority.ts";
import type { Deck, LayoutNode, Pane, Project, Screen } from "./types.ts";

function terminal(id: string): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: id,
    cwd: null,
  };
}

function editor(id: string): Pane {
  return {
    ...terminal(id),
    agentId: null,
    resumeAgent: false,
    editor: { tabs: [{ kind: "file", rel: `${id}.ts`, staged: false }], active: `file:${id}.ts` },
  };
}

function row(ids: string[]): LayoutNode {
  return {
    kind: "split",
    id: `row-${ids.join("")}`,
    direction: "row",
    children: ids.map((id) => ({ kind: "pane", id })),
    sizes: ids.map(() => 1 / ids.length),
  };
}

function deck(id: string, panes: Pane[], focused: string | null): Deck {
  return {
    id,
    name: id,
    tree: row(panes.map((pane) => pane.id)),
    panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
    focused,
    zoomed: null,
  };
}

function project(focusedOne: string, focusedTwo = "t3", extra: Partial<Project> = {}): Project {
  return {
    id: "web",
    name: "web",
    path: "/code/web",
    collapsed: false,
    activeDeckId: "one",
    decks: [
      deck("one", [terminal("t1"), editor("e1"), terminal("t2")], focusedOne),
      deck("two", [terminal("t3"), editor("e3")], focusedTwo),
    ],
    ...extra,
  };
}

const screen: Screen = { id: "s1", projectId: "web", deckId: "two" };

function view(change: Partial<FocusView> & { project?: Project }): FocusView {
  const { project: shown = project("t1"), ...rest } = change;
  return {
    projects: [shown],
    activeProjectId: shown.id,
    screens: [],
    windowFocus: null,
    mainFocused: true,
    ...rest,
  };
}

describe("the pane in front, for agent priority", () => {
  it("is the focused terminal of the main window while it has the keyboard", () => {
    assert.equal(paneInFront(view({ project: project("t2") })), "t2");
  });

  it("is no pane while an editor is focused, or nothing is", () => {
    assert.equal(paneInFront(view({ project: project("e1") })), null);
    assert.equal(paneInFront(view({ project: project("t1"), activeProjectId: null })), null);
  });

  it("is the focused terminal of a screen that has the keyboard", () => {
    const focus = { label: "screen-s1", paneId: "t3" };
    assert.equal(
      paneInFront(view({ screens: [screen], windowFocus: focus, mainFocused: false })),
      "t3",
    );
    const onEditor = view({
      project: project("t1", "e3"),
      screens: [screen],
      windowFocus: { label: "screen-s1", paneId: null },
      mainFocused: false,
    });
    assert.equal(paneInFront(onEditor), null);
  });

  it("is no pane while the board, or no Keel window at all, has the keyboard", () => {
    assert.equal(
      paneInFront(view({ windowFocus: { label: "board", paneId: null }, mainFocused: false })),
      null,
    );
    assert.equal(paneInFront(view({ mainFocused: false })), null);
    // A screen that has closed since it reported focus.
    assert.equal(
      paneInFront(view({ windowFocus: { label: "screen-gone", paneId: "t3" }, mainFocused: false })),
      null,
    );
  });

  it("is never a terminal of a parked project", () => {
    const parked = project("t2", "t3", { parked: { at: 1 } });
    assert.equal(paneInFront(view({ project: parked })), null);
    assert.equal(
      paneInFront(
        view({
          project: parked,
          screens: [screen],
          windowFocus: { label: "screen-s1", paneId: "t3" },
          mainFocused: false,
        }),
      ),
      null,
    );
  });
});

describe("what Rust is told", () => {
  it("names the pane in front only when it matters", () => {
    assert.deepEqual(priorityRequest("background", "t1"), { mode: "background", front: "t1" });
    assert.deepEqual(priorityRequest("always", "t1"), { mode: "always", front: null });
    assert.deepEqual(priorityRequest("never", "t1"), { mode: "never", front: null });
  });
});
