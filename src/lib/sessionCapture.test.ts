import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { codexPeers } from "./sessionCapture.ts";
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
    });
  });

  it("is nothing for a pane that is gone", () => {
    assert.equal(codexPeers([], "missing"), null);
  });
});
