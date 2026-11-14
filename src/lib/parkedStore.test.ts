import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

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
    assert.notEqual(agentOwner("b"), null);
    state().parkProject("api");
    // A spawn already under way when it was parked lands afterwards.
    state().noteActivity("b", "spawn");
    assert.equal(agentOwner("b"), null);
  });
});
