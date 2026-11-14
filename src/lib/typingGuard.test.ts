import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Pane, Project } from "./types.ts";
import { agentOwner, useKeel } from "../state/store.ts";
import { agentMissing, missingAgentReason } from "../state/typing.ts";

const state = useKeel.getState;

function pane(extra: Partial<Pane> = {}): Pane {
  return {
    id: "term",
    agentId: "codex",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: "Codex",
    cwd: null,
    ...extra,
  };
}

function project(body: Pane): Project {
  return {
    id: "project",
    name: "Keel",
    path: "C:\\code\\keel",
    collapsed: false,
    activeDeckId: "deck",
    decks: [{
      id: "deck",
      name: "Deck",
      tree: { kind: "pane", id: body.id },
      focused: body.id,
      zoomed: null,
      panes: { [body.id]: body },
    }],
  };
}

beforeEach(() => {
  Object.assign(globalThis, {
    window: {},
    document: { hasFocus: () => false, activeElement: null },
  });
  mockIPC(() => null);
  useKeel.setState({
    ...useKeel.getInitialState(),
    ready: true,
    restoreStatus: "idle",
    projects: [project(pane())],
    activeProjectId: "project",
    generations: { term: 1 },
  });
  state().noteActivity("term", "spawn");
});

it("a pane saved as an agent pane whose CLI was never seen is a shell to type into", () => {
  // Codex not on PATH: the shell said so and sits at its prompt.
  assert.equal(agentMissing("term"), true);
  assert.equal(agentOwner("term"), null, "nothing can be queued for it");
  assert.match(missingAgentReason("term"), /hasn't seen codex running/);
});

it("once the CLI is seen it can be typed into, and its key stays the same", () => {
  state().noteRunningAgent("term", 1, "codex", "100:1000");
  assert.equal(agentMissing("term"), false);
  const owner = agentOwner("term");
  assert.ok(owner);
  // A second sighting of the same process is the same owner.
  state().noteRunningAgent("term", 1, "codex", "100:1000");
  assert.equal(agentOwner("term"), owner);
  // It exits before Keel notices the shell: missing again, nothing queued survives.
  state().releaseAgent("term", 1, "100:1000");
  assert.equal(agentOwner("term"), null);
});

it("a plain shell or an editor is not an agent pane at all", () => {
  useKeel.setState({ projects: [project(pane({ agentId: null, resumeAgent: false }))] });
  assert.equal(agentMissing("term"), false);
  assert.equal(agentMissing("nowhere"), false);
});
