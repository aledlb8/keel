import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Pane, Project } from "./types.ts";
import { useKeel } from "../state/store.ts";
import { startTurnCheckpoints, useTurns } from "../state/turns.ts";

function pane(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: "Fix the login",
    cwd: "/code/web/app",
    ...extra,
  };
}

function project(panes: Record<string, Pane>): Project {
  return {
    id: "web",
    name: "web",
    path: "/code/web",
    collapsed: false,
    activeDeckId: "deck",
    decks: [{ id: "deck", name: "Deck 1", tree: null, focused: null, zoomed: null, panes }],
  };
}

/** Let the checkpoint calls answer. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

let calls: { folder: string; end: boolean }[] = [];
let answer: (call: { folder: string; end: boolean }, index: number) => unknown;
let stop: () => void = () => {};

beforeEach(() => {
  calls = [];
  answer = (_call, index) => ({
    repo: "/code/web",
    commit: String(index + 1).repeat(40),
    head: "c".repeat(40),
    reason: null,
  });
  useKeel.setState(useKeel.getInitialState());
  useTurns.setState(useTurns.getInitialState());
  // The IPC mock hangs itself on `window`, which Node has none of.
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  mockIPC((cmd, payload) => {
    if (cmd !== "checkpoint_take") return null;
    const call = payload as { folder: string; end: boolean };
    calls.push({ folder: call.folder, end: call.end });
    return answer(call, calls.length - 1);
  });
});

afterEach(() => stop());

describe("turn checkpoints", () => {
  it("checkpoints an agent pane's folder when its turn begins and when it ends", async () => {
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});

    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    let turn = useTurns.getState().turns[0];
    assert.ok(turn);
    assert.deepEqual(calls, [{ folder: "/code/web/app", end: false }]);
    assert.equal(turn.start, "1".repeat(40));
    assert.equal(turn.repo, "/code/web");
    assert.equal(turn.endedAt, null);
    assert.equal(turn.pendingStart, false);

    useKeel.setState({ turnStart: {}, status: { one: "failed" } });
    await settle();
    turn = useTurns.getState().turns[0];
    assert.ok(turn);
    assert.deepEqual(calls[1], { folder: "/code/web/app", end: true });
    assert.equal(turn.end, "2".repeat(40));
    assert.ok(turn.endedAt !== null);
    assert.equal(turn.failed, true);
    assert.equal(turn.pendingEnd, false);
  });

  it("records a turn that got no checkpoint, and why", async () => {
    answer = () => ({ repo: null, commit: null, head: null, reason: "the folder isn't in a git work tree" });
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    const turn = useTurns.getState().turns[0];
    assert.ok(turn);
    assert.equal(turn.start, null);
    assert.equal(turn.missing, "the folder isn't in a git work tree");
  });

  it("leaves plain shells and editors alone", async () => {
    useKeel.setState({
      projects: [
        project({
          shell: pane("shell", { agentId: null }),
          ed: pane("ed", { editor: { tabs: [], active: null } }),
        }),
      ],
    });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { shell: 1_000, ed: 1_000 } });
    await settle();
    assert.deepEqual(calls, []);
    assert.deepEqual(useTurns.getState().turns, []);
  });

  it("ends one turn and begins the next when a pane's start moves", async () => {
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    useKeel.setState({ turnStart: { one: 9_000 } });
    await settle();
    const turns = useTurns.getState().turns;
    assert.equal(turns.length, 2);
    assert.equal(turns[0]!.startedAt, 9_000);
    assert.equal(turns[0]!.endedAt, null);
    assert.ok(turns[1]!.endedAt !== null);
    assert.deepEqual(
      calls.map((call) => call.end),
      [false, true, false],
    );
  });

  it("falls back to the project folder for a pane that never said where it is", async () => {
    useKeel.setState({ projects: [project({ one: pane("one", { cwd: null }) })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    assert.equal(calls[0]?.folder, "/code/web");
  });
});
