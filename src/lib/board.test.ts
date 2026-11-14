import assert from "node:assert/strict";
import { it } from "node:test";

import { boardGroups } from "./board.ts";
import type { Project, Screen } from "./types.ts";

function pane(id: string, agentId: string | null, resumeAgent = agentId !== null) {
  return { id, agentId, accountId: null, resumeAgent, sessionId: null, sessionReady: false, title: id, cwd: null };
}

const projects: Project[] = [{
  id: "p", name: "keel", path: "/keel", collapsed: false, activeDeckId: "d1",
  decks: [
    {
      id: "d1", name: "One", tree: null, focused: null, zoomed: null,
      panes: {
        asking: pane("asking", "claude"),
        broke: pane("broke", "codex"),
        finished: pane("finished", "claude"),
        busy: pane("busy", "claude"),
        resting: pane("resting", "claude"),
        shell: pane("shell", null),
      },
    },
    {
      id: "d2", name: "Two", tree: null, focused: null, zoomed: null,
      panes: {
        dead: pane("dead", "claude"),
        quit: pane("quit", "codex", false),
      },
    },
  ],
} as unknown as Project];

const status = {
  asking: "waiting", broke: "failed", finished: "done", busy: "working",
  resting: "idle", dead: "idle", quit: "idle", shell: "idle",
} as const;

it("groups agents by what they need from you, in F8's order, and leaves out shells", () => {
  const groups = boardGroups(projects, status, { finished: 1, broke: 50, asking: 90 }, { dead: true }, []);
  assert.deepEqual(
    groups.map((group) => [group.title, group.rows.map((row) => row.paneId)]),
    [
      ["Waiting on you", ["asking", "broke", "finished"]],
      ["Working", ["busy"]],
      ["Idle", ["resting"]],
      ["Exited", ["dead", "quit"]],
    ],
  );
});

it("an agent whose process is gone is exited, not idle", () => {
  const groups = boardGroups(projects, { ...status, resting: "idle" }, {}, {}, []);
  const exited = groups.find((group) => group.title === "Exited");
  assert.deepEqual(exited?.rows.map((row) => row.paneId), ["quit"]);
  assert.ok(!groups.find((group) => group.title === "Idle")?.rows.some((row) => row.paneId === "quit"));
});

it("marks agents on a deck in its own window and drops empty groups", () => {
  const screens = [{ id: "s", projectId: "p", deckId: "d2" }] as unknown as Screen[];
  const groups = boardGroups(projects, { ...status, asking: "idle", broke: "idle", finished: "idle", busy: "idle" }, {}, {}, screens);
  assert.deepEqual(groups.map((group) => group.title), ["Idle", "Exited"]);
  const quit = groups[1]!.rows[0]!;
  assert.equal(quit.away, true);
  assert.equal(groups[0]!.rows[0]!.away, false);
});
