import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  agentTargets,
  broadcastPicks,
  composerReady,
  defaultTarget,
  deliveryFor,
  groupTargets,
} from "./agentTargets.ts";
import type { LayoutNode, Pane, Project } from "./types.ts";

function pane(id: string, agentId: string | null, resumeAgent = agentId !== null): Pane {
  return {
    id,
    agentId,
    accountId: null,
    resumeAgent,
    sessionId: null,
    sessionReady: false,
    title: `Pane ${id}`,
    cwd: null,
  };
}

function row(ids: string[]): LayoutNode {
  return {
    kind: "split",
    id: `s-${ids.join("")}`,
    direction: "row",
    children: ids.map((id) => ({ kind: "pane", id })),
    sizes: ids.map(() => 1 / ids.length),
  };
}

function project(id: string, decks: { id: string; panes: Pane[] }[]): Project {
  return {
    id,
    name: `Project ${id}`,
    path: `/code/${id}`,
    activeDeckId: decks[0]?.id ?? null,
    collapsed: false,
    decks: decks.map((deck) => ({
      id: deck.id,
      name: `Deck ${deck.id}`,
      tree: row(deck.panes.map((item) => item.id)),
      panes: Object.fromEntries(deck.panes.map((item) => [item.id, item])),
      zoomed: null,
      focused: null,
    })),
  } as Project;
}

const projects = [
  project("p", [
    { id: "d1", panes: [pane("a", "claude"), pane("sh", null), pane("b", "codex")] },
    { id: "d2", panes: [pane("c", "claude"), pane("gone", "claude", false)] },
  ]),
  project("q", [{ id: "d3", panes: [pane("e", "agy")] }]),
];

describe("agentTargets", () => {
  it("lists live agents only, in order, never a plain shell", () => {
    const targets = agentTargets(projects, { b: true }, { a: "working" });
    assert.deepEqual(
      targets.map((target) => `${target.paneId}:${target.status}`),
      ["a:working", "c:idle", "e:idle"],
    );
    assert.equal(targets[1]?.deckIndex, 1);
  });

  it("never offers a parked project's agents, which would only fail", () => {
    // Parking clears their exits and statuses: they look at rest.
    const asleep = [{ ...projects[0]!, parked: { at: 1 } }, projects[1]!];
    assert.deepEqual(agentTargets(asleep, {}, {}).map((target) => target.paneId), ["e"]);
    assert.deepEqual(broadcastPicks(agentTargets(asleep, {}, {}), "d1"), []);
  });

  it("groups by deck for a checklist", () => {
    const groups = groupTargets(agentTargets(projects, {}, {}));
    assert.deepEqual(
      groups.map((group) => [group.deckId, group.targets.map((target) => target.paneId)]),
      [
        ["d1", ["a", "b"]],
        ["d2", ["c"]],
        ["d3", ["e"]],
      ],
    );
  });
});

describe("defaultTarget", () => {
  const targets = agentTargets(projects.slice(0, 1), {}, {});

  it("prefers the agent you were in most recently", () => {
    assert.equal(defaultTarget(targets, { a: 5, c: 9, e: 99 }, "a"), "c");
  });

  it("falls back to the focused agent, then the first", () => {
    assert.equal(defaultTarget(targets, {}, "b"), "b");
    assert.equal(defaultTarget(targets, {}, "sh"), "a");
    assert.equal(defaultTarget([], {}, null), null);
  });
});

describe("delivery", () => {
  it("sends to an agent at rest and queues for a busy one", () => {
    assert.equal(deliveryFor("idle"), "now");
    assert.equal(deliveryFor("done"), "now");
    assert.equal(deliveryFor("failed"), "now");
    assert.equal(deliveryFor("working"), "queue");
    assert.equal(deliveryFor("waiting"), "hold");
  });

  it("starts a broadcast with the deck's agents that are at rest", () => {
    const targets = agentTargets(projects, {}, { a: "done", b: "working", c: "idle" });
    assert.deepEqual(broadcastPicks(targets, "d1"), ["a"]);
    assert.deepEqual(broadcastPicks(targets, null), []);
  });
});

describe("composerReady", () => {
  it("waits for AGY's composer instead of sending a prompt into workspace trust", () => {
    assert.equal(composerReady("agy", ["──────────", "> ", "──────────", "? for shortcuts"]), true);
    assert.equal(composerReady("agy", ["Do you trust the contents of this project?", "> Yes, I trust this folder", "No, exit"]), false);
    assert.equal(composerReady("agy", ["Choose authentication method", "> Google OAuth"]), false);
  });

  it("reads a known agent's prompt off the screen", () => {
    const prompt = ["Welcome back", "──────────", "❯ ", "──────────", "  ? for shortcuts"];
    assert.equal(composerReady("claude", prompt), true);
    assert.equal(composerReady("claude", ["Select login method:", "❯ 1. Claude account"]), false);
    assert.equal(
      composerReady("claude", ["Do you trust the files in this folder?", "❯ 1. Yes, proceed", "  2. No, exit"]),
      false,
    );
  });

  it("can't tell for an agent whose screen it can't read", () => {
    assert.equal(composerReady("pi", ["> "]), null);
  });
});
