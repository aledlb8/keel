import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Pane, PersistedState, Project } from "./types.ts";
import { listPanes } from "./tree.ts";
import { deckOfPane, useKeel } from "../state/store.ts";
import { useWorkspace } from "../state/workspace.ts";

const state = useKeel.getState;

function pane(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: `Agent ${id}`,
    cwd: null,
    ...extra,
  };
}

function web(): Project {
  return {
    id: "web",
    name: "web",
    path: "/code/web",
    collapsed: false,
    activeDeckId: "one",
    decks: [
      {
        id: "one",
        name: "Deck 1",
        tree: {
          kind: "split",
          id: "s",
          direction: "row",
          children: [
            { kind: "pane", id: "a" },
            { kind: "pane", id: "b" },
          ],
          sizes: [0.5, 0.5],
        },
        panes: {
          a: pane("a", { sessionId: "conv-a", sessionReady: true, titleLocked: true, title: "Fix the login" }),
          b: pane("b"),
        },
        focused: "a",
        zoomed: null,
      },
      {
        id: "two",
        name: "Reviews",
        tree: { kind: "pane", id: "c" },
        panes: { c: pane("c", { sessionId: "conv-c", sessionReady: true }) },
        focused: "c",
        zoomed: null,
      },
    ],
  };
}

let saved: PersistedState[] = [];

function documentOf(payload: unknown): PersistedState | null {
  if (!payload || typeof payload !== "object") return null;
  if ("state" in payload && payload.state && typeof payload.state === "object") {
    return payload.state as PersistedState;
  }
  return null;
}

beforeEach(() => {
  saved = [];
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  useKeel.setState(useKeel.getInitialState());
  mockIPC((cmd, payload) => {
    if (cmd === "detect_agents") return [];
    if (cmd === "state_save") {
      const document = documentOf(payload);
      if (document) saved.push(document);
    }
    return null;
  });
  useKeel.setState({ ready: true, projects: [web()], activeProjectId: "web" });
});

function paneOf(paneId: string): Pane | undefined {
  const project = state().projects.find((item) => item.id === "web");
  return project ? deckOfPane(project, paneId)?.panes[paneId] : undefined;
}

describe("reopening a closed pane", () => {
  it("brings it back on its deck, on its side, with its conversation", () => {
    state().closePane("web", "a");
    assert.equal(state().closed.length, 1);
    assert.equal(paneOf("a"), undefined);

    const reopened = state().reopenClosed();
    assert.ok(reopened);
    assert.equal(reopened.deckId, "one");
    assert.equal(reopened.fresh, 0);
    const id = reopened.paneIds[0]!;
    assert.notEqual(id, "a");
    const back = paneOf(id)!;
    assert.equal(back.sessionId, "conv-a");
    assert.equal(back.sessionReady, true);
    assert.equal(back.resumeAgent, true);
    assert.equal(back.title, "Fix the login");
    assert.equal(back.titleLocked, true);
    const deck = state().projects[0]!.decks[0]!;
    assert.deepEqual(listPanes(deck.tree), [id, "b"]);
    assert.equal(deck.focused, id);
    assert.equal(state().closed.length, 0);
  });

  it("says when an agent has to start a new conversation", () => {
    state().closePane("web", "b");
    assert.equal(state().reopenClosed()?.fresh, 1);
  });

  it("goes to the deck on screen when its own deck has gone", () => {
    state().closePane("web", "a");
    state().removeDeck("web", "one");
    // The deck went too, and is the newest entry; ask for the pane by name.
    const entry = state().closed.find((item) => item.kind === "pane")!;
    const reopened = state().reopenClosed(entry.id)!;
    assert.notEqual(reopened.deckId, "one");
    assert.ok(state().projects[0]!.decks.some((deck) => deck.id === reopened.deckId));
  });

  it("brings a closed deck back whole, as a new deck", () => {
    state().removeDeck("web", "two");
    const entry = state().closed[0]!;
    assert.equal(entry.kind, "deck");
    const reopened = state().reopenClosed()!;
    const deck = state().projects[0]!.decks.find((item) => item.id === reopened.deckId)!;
    assert.equal(deck.name, "Reviews");
    assert.equal(listPanes(deck.tree).length, 1);
    assert.equal(paneOf(reopened.paneIds[0]!)?.sessionId, "conv-c");
    assert.equal(state().projects[0]!.activeDeckId, deck.id);
  });

  it("forgets what belonged to a project that is removed", () => {
    state().closePane("web", "a");
    state().removeProject("web");
    assert.deepEqual(state().closed, []);
    assert.equal(state().reopenClosed(), null);
  });

  it("asks before a one-click close stops a deck's agents", async () => {
    const asked: string[] = [];
    let answer = false;
    Object.assign(globalThis, {
      window: {
        confirm: (message: string) => {
          asked.push(message);
          return answer;
        },
      },
    });
    await useWorkspace.getState().removeDeckSafely("web", "two", true);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /Closing Reviews stops 1 agent/);
    assert.ok(state().projects[0]!.decks.some((deck) => deck.id === "two"));

    answer = true;
    await useWorkspace.getState().removeDeckSafely("web", "two", true);
    assert.ok(!state().projects[0]!.decks.some((deck) => deck.id === "two"));

    // The menus confirm with a second click of their own, so they do not ask.
    await useWorkspace.getState().removeDeckSafely("web", "one");
    assert.equal(asked.length, 2);
  });

  it("is saved with the layout and read back", async () => {
    state().closePane("web", "a");
    await state().flushPersist();
    const document = saved[saved.length - 1]!;
    assert.equal(document.closed?.length, 1);

    mockIPC((cmd) => {
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") return document;
      return null;
    });
    useKeel.setState(useKeel.getInitialState());
    await state().init();
    assert.equal(state().closed[0]?.id, "pane:a");

    // An older file without the field loads with nothing to reopen.
    const { closed: _closed, ...older } = document;
    mockIPC((cmd) => {
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") return older;
      return null;
    });
    useKeel.setState(useKeel.getInitialState());
    await state().init();
    assert.deepEqual(state().closed, []);
  });
});
