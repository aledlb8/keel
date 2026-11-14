import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";

import { startAgentLog, useAwayNote } from "../state/agentLog.ts";
import { useKeel } from "../state/store.ts";
import type { Project } from "./types.ts";
import { AWAY_DELAY_MS } from "./windowFocus.ts";

const state = useKeel.getState;
const START = 1_000_000;
let focused = true;
const windowListeners = new Map<string, () => void>();
let stop: () => void;

function project(): Project {
  const pane = (id: string) => ({
    id, agentId: "claude", accountId: null, resumeAgent: true,
    sessionId: null, sessionReady: false, title: id, cwd: null,
  });
  return {
    id: "project", name: "Project", path: "/code", collapsed: false, activeDeckId: "deck",
    decks: [{
      id: "deck", name: "Deck", focused: "here", zoomed: null,
      tree: {
        kind: "split", id: "split", direction: "row", sizes: [0.5, 0.5],
        children: [{ kind: "pane", id: "here" }, { kind: "pane", id: "there" }],
      },
      panes: { here: pane("here"), there: pane("there") },
    }],
  };
}

/** Let listeners register and queued writes land. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function blur() {
  focused = false;
  windowListeners.get("blur")?.();
}

function focus() {
  focused = true;
  windowListeners.get("focus")?.();
}

beforeEach(async () => {
  focused = true;
  windowListeners.clear();
  Object.assign(globalThis, {
    window: {
      crypto: globalThis.crypto,
      addEventListener: (type: string, listener: () => void) => windowListeners.set(type, listener),
      removeEventListener: (type: string) => windowListeners.delete(type),
    },
    document: { hasFocus: () => focused, activeElement: null },
  });
  mockIPC(() => null, { shouldMockEvents: true });
  mock.timers.enable({ apis: ["Date"], now: START });
  useKeel.setState({
    ...useKeel.getInitialState(),
    projects: [project()],
    activeProjectId: "project",
  });
  useAwayNote.setState({ summary: null });
  stop = startAgentLog();
  await settle();
});

afterEach(() => {
  stop();
  mock.timers.reset();
});

it("logs what agents did while you were away, and says so when you come back", async () => {
  blur();
  mock.timers.tick(5_000);
  useKeel.setState({ status: { here: "done", there: "waiting" } });
  await settle();
  assert.deepEqual(
    state().agentLog.map((entry) => [entry.paneId, entry.kind, entry.seen]),
    [["here", "finished", false], ["there", "asked", false]],
  );

  mock.timers.tick(AWAY_DELAY_MS);
  focus();
  await settle();
  assert.deepEqual(useAwayNote.getState().summary, {
    from: START,
    to: START + 5_000 + AWAY_DELAY_MS,
    waiting: 1,
    failed: 0,
    finished: 1,
    exited: 0,
  });
  assert.equal(state().agentLogMark, START);
  // Back at "here": its entry is seen now; "there" still is not.
  assert.deepEqual(state().agentLog.map((entry) => entry.seen), [true, false]);
});

it("a short look away says nothing, and nothing is said when nothing happened", async () => {
  blur();
  useKeel.setState({ status: { there: "done" } });
  mock.timers.tick(AWAY_DELAY_MS - 1);
  focus();
  await settle();
  assert.equal(useAwayNote.getState().summary, null);

  blur();
  mock.timers.tick(AWAY_DELAY_MS * 2);
  focus();
  await settle();
  assert.equal(useAwayNote.getState().summary, null);
  // The away still moves where "since you were last here" begins.
  assert.equal(state().agentLogMark, START + AWAY_DELAY_MS - 1);
});

it("time in another Keel window is not time away", async () => {
  await emit("window:focus", { label: "board", focused: true });
  blur();
  mock.timers.tick(AWAY_DELAY_MS * 2);
  useKeel.setState({ status: { there: "done" } });
  focus();
  await emit("window:focus", { label: "board", focused: false });
  await settle();
  assert.equal(useAwayNote.getState().summary, null);
  assert.equal(state().agentLog.length, 1);
});

it("a question from the agent you are at is not logged; one from elsewhere is", async () => {
  useKeel.setState({ status: { here: "waiting", there: "waiting" } });
  await settle();
  assert.deepEqual(state().agentLog.map((entry) => entry.paneId), ["there"]);
});

it("an entry says the agent's last line, which the trail reads a moment after the turn ends", async () => {
  const trail = (said: string) => ({ sessionId: "chat", now: null, said, context: null, files: [] });
  useKeel.setState({ trail: { there: trail("Let me run the tests") } });
  useKeel.setState({ status: { there: "done" } });
  await settle();
  mock.timers.tick(900);
  useKeel.setState({ trail: { there: trail("All 42 pass") } });
  await settle();
  assert.deepEqual(state().agentLog.map((entry) => entry.said), ["All 42 pass"]);
});

it("entries of a pane that closes, or whose project is parked, stop counting as unseen", async () => {
  useKeel.setState({ status: { there: "done" } });
  await settle();
  assert.deepEqual(state().agentLog.map((entry) => entry.seen), [false]);
  const [open] = state().projects;
  const { there: _closed, ...panes } = open!.decks[0]!.panes;
  useKeel.setState({
    projects: [{ ...open!, decks: [{ ...open!.decks[0]!, panes, tree: { kind: "pane", id: "here" } }] }],
  });
  await settle();
  assert.deepEqual(state().agentLog.map((entry) => entry.seen), [true]);

  useKeel.setState({ projects: [project()], status: {} });
  await settle();
  useKeel.setState({ status: { there: "failed" } });
  await settle();
  useKeel.setState({ projects: [{ ...project(), parked: { at: START } } as unknown as Project] });
  await settle();
  assert.deepEqual(state().agentLog.map((entry) => entry.seen), [true, true]);
});

it("reopening terminals is not something an agent did", async () => {
  useKeel.setState({ restoreStatus: "restoring" });
  useKeel.setState({ status: { there: "done" } });
  await settle();
  assert.deepEqual(state().agentLog, []);
});
