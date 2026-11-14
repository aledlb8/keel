import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import { DEFAULT_SETTINGS } from "./settings.ts";
import type { PersistedState } from "./types.ts";
import { useKeel } from "../state/store.ts";

const state = useKeel.getState;
let saved: PersistedState[] = [];

function documentOf(payload: unknown): PersistedState | null {
  if (!payload || typeof payload !== "object" || !("state" in payload)) return null;
  return payload.state && typeof payload.state === "object" ? (payload.state as PersistedState) : null;
}

function serve(document: unknown) {
  mockIPC((cmd, payload) => {
    if (cmd === "detect_agents") return [];
    if (cmd === "state_load") return document;
    if (cmd === "state_save") {
      const written = documentOf(payload);
      if (written) saved.push(written);
    }
    return null;
  });
}

beforeEach(() => {
  saved = [];
  if (!("window" in globalThis)) Object.assign(globalThis, { window: {} });
  useKeel.setState(useKeel.getInitialState());
  serve(null);
  useKeel.setState({ ready: true });
});

describe("preferences in the store", () => {
  it("saves only what was changed, and reads it back", async () => {
    state().changeSettings({ terminal: { fontSize: 18 }, alerts: { waitingSound: false } });
    await state().flushPersist();
    const document = saved[saved.length - 1]!;
    assert.deepEqual(document.settings, {
      terminal: { fontSize: 18 },
      alerts: { waitingSound: false },
    });

    serve(document);
    useKeel.setState(useKeel.getInitialState());
    await state().init();
    assert.equal(state().settings.terminal.fontSize, 18);
    assert.equal(state().settings.alerts.waitingSound, false);
    assert.equal(state().settings.alerts.doneSound, true);
  });

  it("writes no settings at all while everything is a default", async () => {
    state().changeSettings({ terminal: { fontSize: 18 } });
    state().changeSettings({ terminal: { fontSize: 15 } });
    await state().flushPersist();
    assert.equal("settings" in saved[saved.length - 1]!, false);
  });

  it("loads a file from before there were preferences with every default", async () => {
    serve({ version: 5, projects: [], workspaces: [], sidebar: [], activeProjectId: null, accounts: [] });
    useKeel.setState(useKeel.getInitialState());
    await state().init();
    assert.deepEqual(state().settings, DEFAULT_SETTINGS);
  });

  it("clamps what a hand-edited file says", async () => {
    serve({
      version: 5,
      projects: [],
      workspaces: [],
      sidebar: [],
      activeProjectId: null,
      accounts: [],
      settings: { terminal: { fontSize: 400, cursorStyle: "triangle" }, window: "no" },
    });
    useKeel.setState(useKeel.getInitialState());
    await state().init();
    assert.equal(state().settings.terminal.fontSize, 24);
    assert.equal(state().settings.terminal.cursorStyle, "bar");
    assert.deepEqual(state().settings.window, DEFAULT_SETTINGS.window);
  });

  it("does nothing for a change that changes nothing", () => {
    const before = state().settings;
    state().changeSettings({ terminal: { fontSize: 15 } });
    assert.equal(state().settings, before);
  });
});
