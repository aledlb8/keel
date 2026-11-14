import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import { mergeSettings } from "./settings.ts";
import type { Pane, Project } from "./types.ts";
import { useKeel } from "../state/store.ts";
import { startTurnCheckpoints, useTurns } from "../state/turns.ts";

function pane(id: string): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: id,
    cwd: "/code/web",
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

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

function checkpoints(on: boolean) {
  const settings = mergeSettings(useKeel.getState().settings, { performance: { turnCheckpoints: on } });
  useKeel.setState({ settings });
}

let calls: boolean[] = [];
let stop: () => void = () => {};

beforeEach(() => {
  calls = [];
  useKeel.setState(useKeel.getInitialState());
  useTurns.setState(useTurns.getInitialState());
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  mockIPC((cmd, payload) => {
    if (cmd !== "checkpoint_take") return null;
    calls.push((payload as { end: boolean }).end);
    return { repo: "/code/web", commit: "a".repeat(40), head: null, reason: null };
  });
});

afterEach(() => stop());

describe("turn checkpoints switched off", () => {
  it("takes no snapshot and records no turn", async () => {
    checkpoints(false);
    useKeel.setState({ projects: [project({ one: pane("one") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    useKeel.setState({ turnStart: {} });
    await settle();
    assert.deepEqual(calls, []);
    assert.deepEqual(useTurns.getState().turns, []);
  });

  it("still ends a turn that began while they were on", async () => {
    useKeel.setState({ projects: [project({ one: pane("one"), two: pane("two") })] });
    stop = startTurnCheckpoints(() => {});
    useKeel.setState({ turnStart: { one: 1_000 } });
    await settle();
    checkpoints(false);
    useKeel.setState({ turnStart: { two: 2_000 } });
    await settle();
    assert.deepEqual(calls, [false, true]);
    const turns = useTurns.getState().turns;
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.paneId, "one");
    assert.ok(turns[0]?.endedAt !== null);
  });
});
