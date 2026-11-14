import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import type { Pane, PersistedState, Project } from "./types.ts";
import { restoreBackup, startEmpty } from "./recovery.ts";
import { useKeel } from "../state/store.ts";

const state = useKeel.getState;

function shell(id: string): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: null,
    sessionReady: false,
    title: "Claude",
    cwd: null,
  };
}

function folder(id: string, paneIds: string[]): Project {
  const panes = Object.fromEntries(paneIds.map((paneId) => [paneId, shell(paneId)]));
  return {
    id,
    name: id,
    path: `/code/${id}`,
    collapsed: false,
    activeDeckId: "deck",
    decks: [
      {
        id: "deck",
        name: "Deck 1",
        tree: paneIds[0] ? { kind: "pane", id: paneIds[0] } : null,
        focused: paneIds[0] ?? null,
        zoomed: null,
        panes,
      },
    ],
  };
}

function documentWith(projects: Project[]): PersistedState {
  return {
    version: 5,
    projects,
    workspaces: [],
    sidebar: projects.map((project) => ({ kind: "project" as const, id: project.id })),
    activeProjectId: projects[0]?.id ?? null,
    accounts: [],
  };
}

function documentOf(payload: unknown): PersistedState | null {
  if (payload && typeof payload === "object" && "state" in payload) {
    return payload.state as PersistedState;
  }
  return null;
}

/** Every IPC call, in order, with what was saved. */
let calls: string[] = [];
let saved: PersistedState[] = [];

beforeEach(() => {
  calls = [];
  saved = [];
  Object.assign(globalThis, { window: { confirm: () => true } });
  useKeel.setState(useKeel.getInitialState());
});

describe("restoring a backup", () => {
  it("from the recovery panel writes nothing until the backup is in place, then reopens from it", async () => {
    const restored = documentWith([folder("web", ["a"])]);
    let onDisk: PersistedState | "broken" = "broken";
    mockIPC((cmd, payload) => {
      calls.push(cmd);
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") {
        return onDisk === "broken" ? Promise.reject("keel.json is missing.") : structuredClone(onDisk);
      }
      if (cmd === "state_restore") {
        onDisk = restored;
        return { backup: null, broken: "keel.json.broken-7" };
      }
      if (cmd === "state_save") saved.push(documentOf(payload)!);
      return null;
    });
    await state().init();
    assert.equal(state().restoreStatus, "failed");
    state().addProject("/code/scratch", "scratch");
    await state().flushPersist();
    assert.equal(saved.length, 0);

    const replaced = await restoreBackup("keel-launch-1.json");
    assert.equal(replaced.broken, "keel.json.broken-7");
    const restoreAt = calls.indexOf("state_restore");
    assert.ok(restoreAt >= 0);
    assert.equal(calls.slice(0, restoreAt).includes("state_save"), false);
    assert.notEqual(state().restoreStatus, "failed");
    assert.deepEqual(state().projects.map((project) => project.id), ["web"]);
    await state().flushPersist();
    assert.deepEqual(saved.at(-1)?.projects.map((project) => project.id), ["web"]);
  });

  it("from the menu saves what is open first, never saves it over the restored file, and restarts every terminal", async () => {
    const restored = documentWith([folder("api", ["a", "c"])]);
    let onDisk: PersistedState = documentWith([folder("web", ["a", "b"])]);
    const killed: string[] = [];
    mockIPC((cmd, payload) => {
      calls.push(cmd);
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") return structuredClone(onDisk);
      if (cmd === "state_restore") {
        onDisk = restored;
        return { backup: "keel-replaced-5.json", broken: null };
      }
      if (cmd === "pty_kill") killed.push((payload as { id: string }).id);
      if (cmd === "state_save") {
        const document = documentOf(payload)!;
        saved.push(document);
        onDisk = document;
      }
      return null;
    });
    await state().init();
    useKeel.setState({ generations: { a: 2 } });
    // An edit still waiting for its debounce must reach disk before the swap.
    state().renameProject("web", "web (edited)");

    const replaced = await restoreBackup("keel-day-2026-11-13.json");
    assert.equal(replaced.backup, "keel-replaced-5.json");
    const restoreAt = calls.indexOf("state_restore");
    const reloadAt = calls.indexOf("state_load", restoreAt);
    assert.equal(saved.some((document) => document.projects[0]?.name === "web (edited)"), true);
    assert.equal(calls.slice(restoreAt, reloadAt).includes("state_save"), false);
    assert.deepEqual(killed.sort(), ["a", "b"]);
    assert.equal(state().generations.a, 3);
    assert.equal(state().generations.b, 1);
    assert.deepEqual(state().projects.map((project) => project.id), ["api"]);
    assert.equal(state().ready, true);
  });

  it("leaves everything as it was when the backup cannot be restored", async () => {
    mockIPC((cmd) => {
      calls.push(cmd);
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") return documentWith([folder("web", ["a"])]);
      if (cmd === "state_restore") return Promise.reject("That backup can't be read.");
      return null;
    });
    await state().init();
    await assert.rejects(restoreBackup("keel-launch-2.json"), /can't be read/);
    assert.equal(state().ready, true);
    assert.equal(calls.includes("pty_kill"), false);
    assert.deepEqual(state().projects.map((project) => project.id), ["web"]);
  });
});

describe("start empty", () => {
  it("keeps the old file before it saves the empty layout", async () => {
    mockIPC((cmd, payload) => {
      calls.push(cmd);
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") return Promise.reject("Saved layout could not be read.");
      if (cmd === "state_set_aside") return { backup: null, broken: "keel.json.broken-3" };
      if (cmd === "state_backups") {
        return { folder: "", present: false, broken: "keel.json.broken-3", error: null, backups: [] };
      }
      if (cmd === "state_save") saved.push(documentOf(payload)!);
      return null;
    });
    await state().init();
    await startEmpty();
    const asideAt = calls.indexOf("state_set_aside");
    const saveAt = calls.indexOf("state_save");
    assert.ok(asideAt >= 0 && saveAt > asideAt);
    assert.deepEqual(saved.at(-1)?.projects, []);
    assert.equal(state().restoreStatus, "idle");
  });

  it("resets nothing when the old file cannot be kept", async () => {
    mockIPC((cmd, payload) => {
      calls.push(cmd);
      if (cmd === "detect_agents") return [];
      if (cmd === "state_load") return Promise.reject("os error 32");
      if (cmd === "state_set_aside") return Promise.reject("Couldn't move the current keel.json aside.");
      if (cmd === "state_save") saved.push(documentOf(payload)!);
      return null;
    });
    await state().init();
    await startEmpty();
    assert.equal(saved.length, 0);
    assert.equal(state().restoreStatus, "failed");
  });
});
