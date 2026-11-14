import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Agent, Pane, Project } from "./types.ts";
import { useKeel } from "../state/store.ts";

const state = useKeel.getState;
const START = 1_760_000_000_000;

const codex: Agent = {
  id: "codex",
  name: "Codex",
  command: "codex",
  short: "CX",
  accent: "#ffffff",
  accountEnv: "CODEX_HOME",
  bins: ["codex"],
  paths: [],
  path: "C:\\bin\\codex.exe",
  installed: true,
  builtin: true,
  session: { resume: "resume {id}", kind: "subcommand", store: "codex" },
};

function pane(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "codex",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: id,
    cwd: null,
    ...extra,
  };
}

function project(panes: Pane[]): Project {
  return {
    id: "project",
    name: "App",
    path: "C:\\code\\app",
    collapsed: false,
    activeDeckId: "deck",
    decks: [{
      id: "deck",
      name: "Deck",
      tree: { kind: "pane", id: panes[0]!.id },
      focused: panes[0]!.id,
      zoomed: null,
      panes: Object.fromEntries(panes.map((item) => [item.id, item])),
    }],
  };
}

const live = (id: string) => state().projects[0]!.decks[0]!.panes[id]!;
const settle = () => new Promise((resolve) => setImmediate(resolve));
let asked: Record<string, unknown>[] = [];
let answer: unknown = null;

beforeEach(() => {
  Object.assign(globalThis, {
    window: {},
    document: { hasFocus: () => false, activeElement: null },
  });
  asked = [];
  answer = null;
  mockIPC((command, args) => {
    if (command !== "codex_pane_session") return null;
    asked.push(args as Record<string, unknown>);
    return answer;
  });
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  useKeel.setState({
    ...useKeel.getInitialState(),
    ready: true,
    restoreStatus: "idle",
    agents: [codex],
    projects: [project([
      pane("p1", { sessionId: "S1", sessionReady: true }),
      pane("p2", { sessionId: "S2", sessionReady: true }),
    ])],
    closed: [{
      kind: "pane", id: "pane:p3", projectId: "project", deckId: "deck", deckName: "Deck", closedAt: 1,
      pane: { agentId: "codex", accountId: null, sessionId: "S9", title: "p3", cwd: null },
    }],
    activeProjectId: "project",
  });
  for (const id of ["p1", "p2"]) state().noteActivity(id, "spawn");
});

afterEach(() => {
  mock.timers.reset();
});

it("asks about the Enter that was pressed, with the other pane's Enters and what is spoken for", async () => {
  state().noteActivity("p2", "input", "\r");
  mock.timers.tick(5_000);
  state().noteActivity("p1", "input", "\r");
  mock.timers.tick(2_000);
  await settle();
  const ask = asked.at(-1)!;
  assert.equal(ask.paneId, "p1");
  assert.equal(ask.enteredMs, START + 5_000);
  assert.equal(ask.linked, "S1");
  assert.deepEqual(ask.rivals, [{ paneId: "p2", submits: [START] }]);
  assert.deepEqual(ask.taken, ["S2", "S9"]);
});

it("binds what Rust names, and unlinks only on the last look", async () => {
  answer = { kind: "unlink" };
  state().noteActivity("p1", "input", "\r");
  mock.timers.tick(2_000);
  await settle();
  assert.equal(live("p1").sessionReady, true, "the first look may come before its own file is written");
  mock.timers.tick(8_000);
  await settle();
  assert.equal(live("p1").sessionReady, false);
  assert.equal(live("p1").sessionId, "S1");

  answer = { kind: "bind", id: "S3" };
  state().noteActivity("p2", "input", "\r");
  mock.timers.tick(2_000);
  await settle();
  assert.equal(live("p2").sessionId, "S3");
  assert.equal(live("p2").sessionReady, true);
});
