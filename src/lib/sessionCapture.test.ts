import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ClosedEntry } from "./closedPanes.ts";
import { codexPeers, SubmitLog, SUBMITS_KEPT_MS } from "./sessionCapture.ts";
import type { Pane, Project } from "./types.ts";

function pane(id: string, patch: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "codex",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: id,
    cwd: null,
    ...patch,
  };
}

function project(id: string, path: string, panes: Pane[]): Project {
  return {
    id,
    name: id,
    path,
    collapsed: false,
    activeDeckId: "deck",
    decks: [{
      id: `${id}-deck`,
      name: "Deck",
      tree: { kind: "pane", id: panes[0]?.id ?? "none" },
      focused: null,
      zoomed: null,
      panes: Object.fromEntries(panes.map((item) => [item.id, item])),
    }],
  };
}

describe("codexPeers", () => {
  it("names other Codex panes in the same folder and the conversations others hold", () => {
    const projects = [
      project("app", "C:\\code\\app", [
        pane("mine"),
        pane("same-folder", { cwd: "c:/code/app/" }),
        pane("other-login", { accountId: "work" }),
        pane("subfolder", { cwd: "C:\\code\\app\\web" }),
        pane("quit", { resumeAgent: false }),
        pane("claude", { agentId: "claude", sessionId: "claude-chat", sessionReady: true }),
        pane("parked", {
          agentId: "grok",
          agentHome: {
            agentId: "codex", accountId: null, resumeAgent: false,
            sessionId: "parked-chat", sessionReady: true, title: "Codex",
          },
        }),
      ]),
      project("other", "C:\\code\\other", [
        pane("elsewhere", { sessionId: "other-chat", sessionReady: true }),
      ]),
    ];
    assert.deepEqual(codexPeers(projects, "mine"), {
      cwd: "C:\\code\\app",
      rivals: ["same-folder"],
      taken: ["claude-chat", "parked-chat", "other-chat"],
      linked: null,
    });
  });

  it("counts conversations on the recently-closed list as taken, and says what this pane has", () => {
    const closedPane = (sessionId: string | null) => ({
      agentId: "codex", accountId: null, sessionId, title: "Codex", cwd: null,
    });
    const closed: ClosedEntry[] = [
      { kind: "pane", id: "pane:p2", projectId: "app", deckId: "d", deckName: "Deck", closedAt: 1,
        pane: closedPane("closed-chat") },
      { kind: "deck", id: "deck:d2", projectId: "app", deckId: "d2", deckName: "Two", closedAt: 2,
        panes: { a: closedPane("deck-chat"), b: closedPane(null) }, tree: null },
    ];
    const projects = [project("app", "C:\\code\\app", [
      pane("mine", { sessionId: "mine-chat", sessionReady: true }),
    ])];
    assert.deepEqual(codexPeers(projects, "mine", closed), {
      cwd: "C:\\code\\app",
      rivals: [],
      taken: ["closed-chat", "deck-chat"],
      linked: "mine-chat",
    });
    // An id it has not linked is not its conversation.
    const unlinked = [project("app", "C:\\code\\app", [pane("mine", { sessionId: "old", sessionReady: false })])];
    assert.equal(codexPeers(unlinked, "mine")?.linked, null);
  });

  it("is nothing for a pane that is gone", () => {
    assert.equal(codexPeers([], "missing"), null);
  });
});

describe("SubmitLog", () => {
  it("keeps a pane's recent Enters, and lets old ones go", () => {
    const log = new SubmitLog();
    log.note("p", 1_000);
    log.note("p", 5_000);
    log.note("q", 6_000);
    assert.deepEqual(log.since("p", 2_000), [5_000]);
    log.note("p", 5_000 + SUBMITS_KEPT_MS);
    assert.deepEqual(log.since("p", 0), [5_000, 5_000 + SUBMITS_KEPT_MS]);
    assert.deepEqual(log.since("nobody", 0), []);
  });
});
