import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { followSpecs } from "./trailFollow.ts";
import type { Pane, Project } from "./types.ts";
import { useKeel } from "../state/store.ts";

function pane(id: string, patch: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: `chat-${id}`,
    sessionReady: true,
    title: id,
    cwd: null,
    ...patch,
  };
}

function project(panes: Pane[]): Project {
  return {
    id: "project",
    name: "Project",
    path: "C:\\code\\app",
    collapsed: false,
    activeDeckId: "deck",
    decks: [{
      id: "deck",
      name: "Deck",
      tree: { kind: "pane", id: panes[0]?.id ?? "none" },
      focused: null,
      zoomed: null,
      panes: Object.fromEntries(panes.map((item) => [item.id, item])),
    }],
  };
}

describe("followSpecs", () => {
  it("follows live agents with a linked conversation Keel can read", () => {
    const specs = followSpecs([project([
      pane("claude"),
      pane("codex", { agentId: "codex", accountId: "work", cwd: "C:\\code\\app\\web" }),
      pane("grok", { agentId: "grok" }),
    ])], {}, {});
    assert.deepEqual(specs.map((spec) => spec.paneId), ["claude", "codex", "grok"]);
    assert.deepEqual(specs[1], {
      paneId: "codex",
      agentId: "codex",
      accountId: "work",
      sessionId: "chat-codex",
      cwd: "C:\\code\\app\\web",
      root: "C:\\code\\app",
    });
    assert.equal(specs[0]?.cwd, "C:\\code\\app", "no folder of its own is the project's");
  });

  it("leaves out panes that have no trail to follow", () => {
    const specs = followSpecs([project([
      pane("opencode", { agentId: "opencode" }),
      pane("shell", { agentId: null }),
      pane("quit", { resumeAgent: false }),
      pane("unlinked", { sessionReady: false }),
      pane("bad-id", { sessionId: "has space" }),
      pane("editor", { editor: { tabs: [], active: null } }),
      pane("exited"),
      pane("closing"),
    ])], { exited: true }, { closing: true });
    assert.deepEqual(specs, []);
  });

  it("leaves out a parked project's panes, however early it comes", () => {
    const asleep = { ...project([pane("old")]), id: "old", parked: { at: 1 } };
    const awake = { ...project([pane("new")]), id: "new" };
    assert.deepEqual(followSpecs([asleep, awake], {}, {}).map((spec) => spec.paneId), ["new"]);
  });
});

describe("noteTrail", () => {
  afterEach(() => {
    useKeel.setState({ trail: {} });
  });

  it("keeps one trail per pane and drops it on null", () => {
    const trail = { sessionId: "s1", now: null, said: "Done.", context: null, files: [] };
    const before = useKeel.getState();
    before.noteTrail("p1", trail);
    assert.deepEqual(useKeel.getState().trail, { p1: trail });
    useKeel.getState().noteTrail("p1", null);
    assert.deepEqual(useKeel.getState().trail, {});
    // Dropping what is not there changes nothing at all.
    const quiet = useKeel.getState();
    quiet.noteTrail("p1", null);
    assert.equal(useKeel.getState(), quiet);
  });
});
