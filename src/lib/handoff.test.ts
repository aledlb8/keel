import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import {
  canHandOff,
  handoffInterrupted,
  handoffProblem,
  handoffTargets,
  handoffTitle,
  targetLabel,
} from "./handoff.ts";
import type { Agent, Pane, Project } from "./types.ts";
import { useKeel } from "../state/store.ts";

function agent(id: string, extra: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id === "claude" ? "Claude Code" : id,
    command: id,
    short: id.slice(0, 2).toUpperCase(),
    accent: "",
    bins: [],
    paths: [],
    path: `/bin/${id}`,
    installed: true,
    builtin: true,
    ...extra,
  };
}

function pane(extra: Partial<Pane> = {}): Pane {
  return {
    id: "p1",
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: "11111111-2222-4333-8444-555555555555",
    sessionReady: true,
    title: "Fix login",
    cwd: null,
    ...extra,
  };
}

describe("canHandOff", () => {
  it("needs a linked conversation from an agent Keel can read", () => {
    assert.equal(canHandOff(pane()), true);
    for (const agentId of ["codex", "grok", "opencode"]) {
      assert.equal(canHandOff(pane({ agentId })), true, agentId);
    }
    assert.equal(canHandOff(pane({ agentId: "pi" })), false, "Keel has no reader for Pi's conversations");
    assert.equal(canHandOff(pane({ agentId: null })), false);
    assert.equal(canHandOff(pane({ sessionReady: false })), false);
    assert.equal(canHandOff(pane({ sessionId: null })), false);
    assert.equal(canHandOff(pane({ sessionId: "bad;id" })), false);
    assert.equal(canHandOff(pane({ editor: { tabs: [], active: null } })), false);
  });

  it("still works once the agent has exited, since the conversation is on disk", () => {
    assert.equal(canHandOff(pane({ resumeAgent: false })), true);
  });
});

describe("handoffProblem", () => {
  const claude = agent("claude");
  const codex = agent("codex");

  it("is nothing for a pane the menu would offer", () => {
    assert.equal(handoffProblem("p1", pane(), claude, "codex", codex, false), null);
  });

  it("says in words why a handoff asked for by id can't start", () => {
    assert.equal(handoffProblem("p9", undefined, undefined, "codex", codex, false), "There is no pane p9.");
    assert.equal(
      handoffProblem("p1", pane(), claude, "aider", undefined, false),
      "Keel doesn't know the agent aider.",
    );
    assert.equal(
      handoffProblem("p1", pane({ sessionReady: false }), claude, "codex", codex, false),
      "p1 has no conversation Keel can read and hand off.",
    );
    assert.equal(
      handoffProblem("p1", pane(), claude, "codex", codex, true),
      "p1 is already handing off.",
    );
  });
});

describe("handoffTargets", () => {
  it("lists installed agents and offers a profile choice only where one exists", () => {
    const targets = handoffTargets(
      [
        agent("claude"),
        agent("codex", { accountEnv: "CODEX_HOME" }),
        agent("grok", { accountEnv: "GROK_HOME" }),
        agent("aider", { installed: false }),
        agent("goose", { hidden: true }),
      ],
      [
        { id: "work", agentId: "grok", name: "Work" },
        { id: "other", agentId: "claude", name: "Ignored, claude has no profiles" },
      ],
    );
    assert.deepEqual(
      targets.map((target) => target.agent.id),
      ["claude", "codex", "grok"],
    );
    assert.deepEqual(targets[0]?.profiles, []);
    assert.deepEqual(targets[1]?.profiles, []);
    assert.deepEqual(targets[2]?.profiles, [
      { accountId: null, label: "Default" },
      { accountId: "work", label: "Work" },
    ]);
  });
});

describe("labels", () => {
  it("says when an agent hands to a fresh chat of itself", () => {
    assert.equal(targetLabel(agent("claude"), "claude"), "Claude Code (new chat)");
    assert.equal(targetLabel(agent("codex"), "claude"), "codex");
  });

  it("names the new pane after the work and where it came from, within 60 characters", () => {
    assert.equal(handoffTitle("Fix login", "CC"), "Fix login · from CC");
    assert.equal(handoffTitle("  ", "CC"), "Handoff · from CC");
    const long = handoffTitle("x".repeat(100), "CC");
    assert.equal(long.length, 60);
    assert.ok(long.endsWith("… · from CC"));
  });
});

describe("a handoff under way", () => {
  function project(): Project {
    return {
      id: "web",
      name: "web",
      path: "/code/web",
      collapsed: false,
      activeDeckId: "deck",
      decks: [{
        id: "deck",
        name: "Deck 1",
        tree: { kind: "pane", id: "p1" },
        panes: { p1: pane() },
        focused: "p1",
        zoomed: null,
      }],
    };
  }

  beforeEach(() => {
    if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
    mockIPC(() => null);
    useKeel.setState(useKeel.getInitialState());
    useKeel.setState({ ready: true, projects: [project()], activeProjectId: "web" });
  });

  it("goes on while the pane is there and its project awake", () => {
    assert.equal(handoffInterrupted(useKeel.getState().projects, "web", "p1"), null);
  });

  it("stops when the project is parked, though parking reports no exit", () => {
    useKeel.getState().parkProject("web");
    // The wait for notes used to end only on an exit, which parking clears.
    assert.equal("p1" in useKeel.getState().exited, false);
    assert.match(handoffInterrupted(useKeel.getState().projects, "web", "p1") ?? "", /web was parked/);
  });

  it("stops when the pane is closed or the project removed", () => {
    useKeel.getState().closePane("web", "p1");
    assert.equal("p1" in useKeel.getState().exited, false);
    assert.match(handoffInterrupted(useKeel.getState().projects, "web", "p1") ?? "", /pane was closed/);
    assert.match(handoffInterrupted([], "web", "p1") ?? "", /project was removed/);
  });
});
