import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Pane, Project } from "./types.ts";
import { activeDeck, useKeel } from "../state/store.ts";
import {
  canGoBack,
  forgetHistory,
  goBack,
  goForward,
  goToDeck,
  goToProject,
  jumpTo,
} from "../state/navigation.ts";

const state = useKeel.getState;

function pane(id: string): Pane {
  return {
    id,
    agentId: null,
    accountId: null,
    resumeAgent: false,
    sessionId: null,
    sessionReady: false,
    title: id,
    cwd: null,
  };
}

function project(id: string, decks: { id: string; panes: string[] }[]): Project {
  return {
    id,
    name: id,
    path: `/code/${id}`,
    collapsed: false,
    activeDeckId: decks[0]!.id,
    decks: decks.map((deck) => ({
      id: deck.id,
      name: deck.id,
      tree:
        deck.panes.length === 0
          ? null
          : deck.panes.length === 1
            ? { kind: "pane", id: deck.panes[0]! }
            : {
                kind: "split",
                id: `s-${deck.id}`,
                direction: "row",
                children: deck.panes.map((paneId) => ({ kind: "pane" as const, id: paneId })),
                sizes: deck.panes.map(() => 1 / deck.panes.length),
              },
      panes: Object.fromEntries(deck.panes.map((paneId) => [paneId, pane(paneId)])),
      focused: deck.panes[0] ?? null,
      zoomed: null,
    })),
  };
}

/** Where the main window is: project, deck, focused pane. */
function where() {
  const current = state().projects.find((item) => item.id === state().activeProjectId);
  const deck = activeDeck(current);
  return [current?.id, deck?.id, deck?.focused];
}

beforeEach(() => {
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  useKeel.setState(useKeel.getInitialState());
  mockIPC(() => null);
  useKeel.setState({
    ready: true,
    activeProjectId: "web",
    projects: [
      project("web", [
        { id: "w1", panes: ["a", "b"] },
        { id: "w2", panes: ["c"] },
      ]),
      project("api", [{ id: "x1", panes: ["x"] }]),
    ],
  });
  forgetHistory();
});

describe("focusing the pane that way", () => {
  it("moves focus by where panes sit", () => {
    state().focusPaneToward("web", "right");
    assert.deepEqual(where(), ["web", "w1", "b"]);
    state().focusPaneToward("web", "right");
    assert.deepEqual(where(), ["web", "w1", "b"]);
    state().focusPaneToward("web", "left");
    assert.deepEqual(where(), ["web", "w1", "a"]);
  });

  it("takes fullscreen along while a pane fills the deck", () => {
    state().toggleZoom("web", "a");
    state().focusPaneToward("web", "right");
    const deck = activeDeck(state().projects[0]);
    assert.equal(deck?.focused, "b");
    assert.equal(deck?.zoomed, "b");
  });
});

describe("going back and forward", () => {
  it("returns to where each deliberate jump started", () => {
    goToDeck("web", "w2");
    assert.deepEqual(where(), ["web", "w2", "c"]);
    jumpTo("x");
    assert.deepEqual(where(), ["api", "x1", "x"]);

    assert.equal(goBack(), "c");
    assert.deepEqual(where(), ["web", "w2", "c"]);
    goBack();
    assert.deepEqual(where(), ["web", "w1", "a"]);
    goForward();
    goForward();
    assert.deepEqual(where(), ["api", "x1", "x"]);
  });

  it("does not count moving focus inside a deck as somewhere to go back to", () => {
    goToProject("api");
    // Focus moves within a deck without a jump; Back still leaves the deck.
    goToDeck("web", "w1");
    state().focusPane("web", "b");
    goBack();
    assert.deepEqual(where(), ["api", "x1", "x"]);
    // And forward lands on the pane you had moved to, not the one you arrived at.
    goForward();
    assert.deepEqual(where(), ["web", "w1", "b"]);
  });

  it("skips a place that has gone", () => {
    goToDeck("web", "w2");
    goToProject("api");
    state().removeDeck("web", "w2");
    goBack();
    assert.deepEqual(where(), ["web", "w1", "a"]);
    assert.equal(canGoBack(), false);
  });
});
