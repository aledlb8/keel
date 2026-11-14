import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { inFrontOf } from "./inFront.ts";
import { listPanes } from "./tree.ts";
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

function view(project: Project, screens: Screen[] = []) {
  return { projects: [project], activeProjectId: project.id, screens };
}

const web = (focused: string, extra: Partial<Project> = {}): Project => ({
  id: "web",
  name: "web",
  path: "/code/web",
  collapsed: false,
  activeDeckId: "one",
  decks: [
    deck("one", [terminal("t1"), editor("e1"), terminal("t2"), editor("e2")], focused),
    deck("two", [terminal("t3")], "t3"),
  ],
  ...extra,
});

describe("what you are in front of", () => {
  it("is the focused pane of the deck the main window shows", () => {
    const front = inFrontOf(view(web("t2")));
    assert.equal(front.project?.id, "web");
    assert.equal(front.deck?.id, "one");
    assert.equal(front.focused, "t2");
    assert.equal(front.drawn, front.deck);
  });

  it("is never a deck in a window of its own", () => {
    const front = inFrontOf(view(web("t2"), [{ id: "s", projectId: "web", deckId: "one" }]));
    assert.equal(front.deck?.id, "two");
    assert.equal(front.focused, "t3");
  });

  it("in a parked project, is an editor the canvas draws, never a hidden terminal", () => {
    const parked = { parked: { at: 1 } };
    // Focus was on a terminal when it was parked: the first editor drawn is in front.
    const front = inFrontOf(view(web("t1", parked)));
    assert.equal(front.deck?.id, "one");
    assert.equal(front.focused, "e1");
    assert.deepEqual(listPanes(front.drawn?.tree ?? null), ["e1", "e2"]);
    assert.equal(inFrontOf(view(web("e2", parked))).focused, "e2");
    // With no editor on the deck there is no pane in front at all.
    const bare = { ...web("t1", parked), activeDeckId: "two" };
    assert.equal(inFrontOf(view(bare)).focused, null);
    assert.equal(inFrontOf(view(bare)).drawn?.tree, null);
  });

  it("is nothing with no project in front", () => {
    const front = inFrontOf({ projects: [web("t1")], activeProjectId: null, screens: [] });
    assert.deepEqual(front, { project: null, deck: null, drawn: null, focused: null });
  });
});
