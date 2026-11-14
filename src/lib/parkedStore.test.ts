import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import { inFrontOf } from "./inFront.ts";
import { isParked } from "./parking.ts";
import { listPanes } from "./tree.ts";
import type { Deck, LayoutNode, Pane, Project } from "./types.ts";
import { agentOwner, useKeel } from "../state/store.ts";

const state = useKeel.getState;

function agent(id: string): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: `chat-${id}`,
    sessionReady: true,
    title: `Agent ${id}`,
    cwd: null,
  };
}

function editor(id: string): Pane {
  return {
    ...agent(id),
    agentId: null,
    resumeAgent: false,
    sessionId: null,
    sessionReady: false,
    title: `${id}.ts`,
    editor: { tabs: [{ kind: "file", rel: `${id}.ts`, staged: false }], active: `file:${id}.ts` },
  };
}

function project(id: string, deck: Deck, extra: Partial<Project> = {}): Project {
  return { id, name: id, path: `/code/${id}`, collapsed: false, activeDeckId: deck.id, decks: [deck], ...extra };
}

function deckOf(id: string, tree: LayoutNode | null, panes: Pane[], focused: string | null): Deck {
  return {
    id,
    name: id,
    tree,
    panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
    focused,
    zoomed: null,
  };
}

beforeEach(() => {
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  useKeel.setState(useKeel.getInitialState());
  mockIPC((cmd) => (cmd === "detect_agents" ? [] : null));
});

describe("the agent in a parked pane", () => {
  it("is nobody a message could be queued for, even after a late spawn", () => {
    useKeel.setState({
      ready: true,
      projects: [project("api", deckOf("deck", { kind: "pane", id: "b" }, [agent("b")], "b"))],
      activeProjectId: "api",
    });
    state().noteActivity("b", "spawn");
    // The process watcher has seen the CLI: only then is there an agent to type into.
    state().noteRunningAgent("b", state().generations.b ?? 0, "claude", "100:1000");
    assert.notEqual(agentOwner("b"), null);
    state().parkProject("api");
    // A spawn already under way when it was parked lands afterwards, and so
    // does the watcher's sighting of its CLI.
    state().noteActivity("b", "spawn");
    state().noteRunningAgent("b", state().generations.b ?? 0, "claude", "100:1000");
    assert.equal(agentOwner("b"), null);
  });
});

describe("moving about a parked deck by keyboard", () => {
  /** e1 | t1 | e2 | t2, with t1 twice as wide as the rest; the editors are all that is drawn. */
  function setUp(focused: string, parked = true) {
    const tree: LayoutNode = {
      kind: "split",
      id: "row",
      direction: "row",
      children: ["e1", "t1", "e2", "t2"].map((id) => ({ kind: "pane", id })),
      sizes: [0.2, 0.4, 0.2, 0.2],
    };
    const deck = deckOf("deck", tree, [editor("e1"), agent("t1"), editor("e2"), agent("t2")], focused);
    useKeel.setState({
      ready: true,
      projects: [project("api", deck, parked ? { parked: { at: 1 } } : {})],
      activeProjectId: "api",
    });
  }
  const deck = () => state().projects[0]!.decks[0]!;

  it("Ctrl+Tab steps between the editors on screen, never onto a hidden terminal", () => {
    setUp("e1");
    state().cyclePane("api", 1);
    assert.equal(deck().focused, "e2");
    state().cyclePane("api", 1);
    assert.equal(deck().focused, "e1");
    // Awake, the terminals are in the round.
    setUp("e1", false);
    state().cyclePane("api", 1);
    assert.equal(deck().focused, "t1");
  });

  it("Alt+arrow goes to the editor that way on screen, fullscreen too", () => {
    setUp("e1");
    state().focusPaneToward("api", "right");
    assert.equal(deck().focused, "e2");
    useKeel.setState({
      projects: state().projects.map((item) => ({
        ...item,
        decks: item.decks.map((entry) => ({ ...entry, zoomed: "e2" })),
      })),
    });
    state().focusPaneToward("api", "left");
    assert.equal(deck().focused, "e1");
    assert.equal(deck().zoomed, "e1");
  });

  it("starts from the editor drawn as focused when a hidden terminal had the focus", () => {
    // e1 is drawn as focused, so back one wraps round to e2.
    setUp("t1");
    state().cyclePane("api", -1);
    assert.equal(deck().focused, "e2");
  });

  it("Balance evens out the editors and leaves the hidden terminals' sizes alone", () => {
    setUp("e1");
    state().balanceLayout("api");
    const tree = deck().tree;
    assert.ok(tree?.kind === "split");
    assert.deepEqual(tree.sizes.map((size) => Math.round(size * 100)), [20, 40, 20, 20]);
    // Uneven editors are evened out between themselves.
    useKeel.setState({
      projects: state().projects.map((item) => ({
        ...item,
        decks: item.decks.map((entry) => ({ ...entry, tree: { ...tree, sizes: [0.3, 0.4, 0.1, 0.2] } })),
      })),
    });
    state().balanceLayout("api");
    const after = deck().tree;
    assert.ok(after?.kind === "split");
    assert.deepEqual(after.sizes.map((size) => Math.round(size * 100)), [20, 40, 20, 20]);
  });

  it("splitting the editor in front opens another editor and wakes nothing", () => {
    setUp("t1");
    const front = inFrontOf(state()).focused;
    assert.equal(front, "e1");
    state().duplicatePane("api", front!, "row");
    assert.ok(isParked(state().projects[0]));
    const added = listPanes(deck().tree).filter((id) => !["e1", "t1", "e2", "t2"].includes(id));
    assert.equal(added.length, 1);
    assert.ok(deck().panes[added[0]!]?.editor);
  });

  it("does nothing on a parked deck with no editor on it", () => {
    useKeel.setState({
      ready: true,
      projects: [
        project(
          "api",
          deckOf(
            "deck",
            { kind: "split", id: "row", direction: "row", children: [{ kind: "pane", id: "t1" }, { kind: "pane", id: "t2" }], sizes: [0.7, 0.3] },
            [agent("t1"), agent("t2")],
            "t1",
          ),
          { parked: { at: 1 } },
        ),
      ],
      activeProjectId: "api",
    });
    const before = structuredClone(deck());
    state().cyclePane("api", 1);
    state().focusPaneToward("api", "right");
    state().balanceLayout("api");
    assert.deepEqual(deck(), before);
  });
});
