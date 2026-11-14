import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Pane, Project, Screen } from "./types.ts";
import { listPanes } from "./tree.ts";
import { useKeel } from "../state/store.ts";

const state = useKeel.getState;

function pane(id: string): Pane {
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

function web(): Project {
  return {
    id: "web",
    name: "web",
    path: "/code/web",
    collapsed: false,
    activeDeckId: "home",
    decks: [
      {
        id: "home",
        name: "Deck 1",
        tree: { kind: "pane", id: "a" },
        panes: { a: pane("a") },
        focused: "a",
        zoomed: null,
      },
      {
        id: "pop",
        name: "Watching p",
        tree: { kind: "pane", id: "p" },
        panes: { p: pane("p") },
        focused: "p",
        zoomed: null,
      },
      {
        id: "side",
        name: "Side",
        tree: { kind: "pane", id: "s" },
        panes: { s: pane("s") },
        focused: "s",
        zoomed: null,
      },
    ],
  };
}

const popped: Screen = { id: "s1", projectId: "web", deckId: "pop", returnTo: "home", onTop: true };
const side: Screen = { id: "s2", projectId: "web", deckId: "side" };
const closedWindows: string[] = [];

beforeEach(() => {
  closedWindows.length = 0;
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  useKeel.setState(useKeel.getInitialState());
  mockIPC((cmd, payload) => {
    if (cmd === "screen_close") closedWindows.push((payload as { id: string }).id);
    return null;
  });
  useKeel.setState({
    ready: true,
    activeProjectId: "web",
    projects: [web()],
    screens: [popped, side],
  });
});

describe("arrangeScreens", () => {
  it("sends a popped-out pane home when the new arrangement has no window for it", () => {
    state().arrangeScreens({ screens: [side] });
    const decks = state().projects[0]!.decks;
    assert.deepEqual(decks.map((deck) => deck.id), ["home", "side"]);
    assert.deepEqual(listPanes(decks[0]!.tree).sort(), ["a", "p"]);
    assert.deepEqual(state().screens.map((screen) => screen.id), ["s2"]);
    assert.deepEqual(closedWindows, ["s1"]);
  });

  it("leaves an ordinary deck as a deck when its window goes", () => {
    state().arrangeScreens({ screens: [popped] });
    const decks = state().projects[0]!.decks;
    assert.deepEqual(decks.map((deck) => deck.id), ["home", "pop", "side"]);
    assert.deepEqual(state().screens.map((screen) => screen.id), ["s1"]);
  });

  it("keeps a popped-out pane's window the arrangement still has", () => {
    state().arrangeScreens({ screens: [popped, side] });
    assert.deepEqual(state().screens.map((screen) => screen.id), ["s1", "s2"]);
    assert.equal(state().projects[0]!.decks.length, 3);
  });
});
