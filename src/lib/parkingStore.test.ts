import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import { applySession } from "./launch.ts";
import { AUTO_PARK_AFTER_MS, isParked } from "./parking.ts";
import { startSupervisor } from "./supervisor.ts";
import type { Pane, PersistedState, Project } from "./types.ts";
import { startAttentionTracking, useKeel } from "../state/store.ts";
import { askToPark } from "../state/parking.ts";

const state = useKeel.getState;
const DAY = 24 * 60 * 60 * 1000;

function agent(id: string, extra: Partial<Pane> = {}): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: `chat-${id}`,
    sessionReady: true,
    title: `Agent ${id}`,
    cwd: null,
    ...extra,
  };
}

function editor(id: string): Pane {
  return {
    ...agent(id, { agentId: null, resumeAgent: false, sessionId: null, sessionReady: false }),
    title: "a.ts",
    editor: { tabs: [{ kind: "file", rel: "a.ts", staged: false }], active: "file:a.ts" },
  };
}

function project(id: string, panes: Pane[], extra: Partial<Project> = {}): Project {
  const ids = panes.map((pane) => pane.id);
  return {
    id,
    name: id,
    path: `/code/${id}`,
    collapsed: false,
    activeDeckId: `${id}-deck`,
    decks: [
      {
        id: `${id}-deck`,
        name: "Deck 1",
        tree:
          ids.length < 2
            ? ids[0]
              ? { kind: "pane", id: ids[0] }
              : null
            : {
                kind: "split",
                id: `split-${id}`,
                direction: "row",
                children: ids.map((pane) => ({ kind: "pane", id: pane })),
                sizes: ids.map(() => 1 / ids.length),
              },
        panes: Object.fromEntries(panes.map((pane) => [pane.id, pane])),
        focused: ids[0] ?? null,
        zoomed: null,
      },
    ],
    ...extra,
  };
}

function documentOf(payload: unknown): PersistedState | null {
  if (!payload || typeof payload !== "object") return null;
  if ("state" in payload && payload.state && typeof payload.state === "object") {
    return payload.state as PersistedState;
  }
  return null;
}

let calls: { cmd: string; payload: unknown }[] = [];
let saved: PersistedState[] = [];
let disk: unknown = null;
let confirmAnswer = true;
let asked: string[] = [];

function ipc() {
  mockIPC((cmd, payload) => {
    calls.push({ cmd, payload });
    if (cmd === "detect_agents") {
      return [{
        id: "claude", name: "Claude Code", command: "claude", short: "CC", accent: "",
        session: { resume: "--resume {id}" }, bins: [], paths: [], path: "claude",
        installed: true, builtin: true,
      }];
    }
    if (cmd === "state_load") return structuredClone(disk);
    if (cmd === "state_save") {
      const document = documentOf(payload);
      if (document) {
        saved.push(structuredClone(document));
        disk = structuredClone(document);
      }
      return;
    }
    return null;
  });
}

function killed(): string[] {
  return calls
    .filter((call) => call.cmd === "pty_kill")
    .map((call) => (call.payload as { id: string }).id);
}

function spawned(): { id: string; generation: number; command: string | null }[] {
  return calls
    .filter((call) => call.cmd === "pty_spawn")
    .map((call) => (call.payload as { options: { id: string; generation: number; command: string | null } }).options);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  calls = [];
  saved = [];
  disk = null;
  confirmAnswer = true;
  asked = [];
  Object.assign(globalThis, {
    window: {
      confirm: (message: string) => {
        asked.push(message);
        return confirmAnswer;
      },
    },
  });
  useKeel.setState(useKeel.getInitialState());
  ipc();
});

describe("parking a project", () => {
  function setUp() {
    useKeel.setState({
      ready: true,
      projects: [
        project("web", [agent("a")]),
        project("api", [agent("b"), agent("c", { sessionReady: false, title: "Fix the login" }), editor("e")]),
      ],
      activeProjectId: "web",
      status: { a: "working", b: "waiting", c: "done" },
      doneAt: { b: 10, c: 20 },
      exited: {},
      generations: { b: 2 },
    });
  }

  it("stops its terminals, keeps every pane as it was, and marks it parked", () => {
    setUp();
    const before = structuredClone(state().projects[1]!.decks);
    state().parkProject("api");
    const api = state().projects[1]!;
    assert.ok(isParked(api));
    assert.equal(typeof api.parked.at, "number");
    assert.deepEqual(api.decks, before);
    assert.deepEqual(killed().sort(), ["b", "c"]);
    assert.deepEqual(state().status, { a: "working" });
    assert.deepEqual(state().doneAt, {});
    // Whatever the stopped processes still say is a generation that is over.
    assert.equal(state().generations.b, 3);
    assert.equal(state().generations.c, 1);
    assert.equal(state().generations.e, undefined);
  });

  it("takes its panes out of a restore still under way, rather than counting them restored", () => {
    setUp();
    useKeel.setState({
      restoreStatus: "restoring",
      restorePanes: { a: true, b: true, c: true },
      restoreLeft: 3,
    });
    state().parkProject("api");
    assert.deepEqual(state().restorePanes, { a: true });
    assert.equal(state().restoreLeft, 1);
    assert.equal(state().restoreStatus, "restoring");
  });

  it("ignores what the stopped process reports after it", () => {
    setUp();
    state().parkProject("api");
    state().notePaneExit("b", 2);
    state().releaseAgent("b", 2);
    assert.equal("b" in state().exited, false);
    const pane = state().projects[1]!.decks[0]!.panes.b!;
    assert.equal(pane.resumeAgent, true);
    assert.equal(pane.sessionId, "chat-b");
  });

  it("brings its windows of their own home", () => {
    setUp();
    useKeel.setState({ screens: [{ id: "scr", projectId: "api", deckId: "api-deck" }] });
    state().parkProject("api");
    assert.deepEqual(state().screens, []);
    // And none opens for it while it sleeps.
    state().openScreen("api", "api-deck");
    assert.deepEqual(state().screens, []);
  });

  it("asks first, naming the agent whose conversation will start fresh", async () => {
    setUp();
    confirmAnswer = false;
    assert.equal(await askToPark("api"), false);
    assert.equal(isParked(state().projects[1]), false);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /stops 2 agents/);
    assert.match(asked[0]!, /except Fix the login/);
    confirmAnswer = true;
    assert.equal(await askToPark("api"), true);
    assert.equal(isParked(state().projects[1]), true);
  });

  it("does not ask when nothing in it runs", async () => {
    setUp();
    useKeel.setState({ exited: { b: true, c: true } });
    assert.equal(await askToPark("api"), true);
    assert.equal(asked.length, 0);
  });

  it("wakes with each agent on the conversation it had", () => {
    setUp();
    state().parkProject("api");
    state().wakeProject("api");
    const api = state().projects[1]!;
    assert.equal(isParked(api), false);
    assert.ok(!("parked" in api));
    assert.ok(typeof api.openedAt === "number");
    const pane = api.decks[0]!.panes.b!;
    assert.equal(
      applySession("claude", { resume: "--resume {id}" }, pane),
      'claude --resume "chat-b"',
    );
  });

  it("wakes when you ask it for a terminal", () => {
    setUp();
    state().parkProject("api");
    state().addPane("api", { agentId: null });
    assert.equal(isParked(state().projects[1]), false);
  });

  it("selecting or reopening into it wakes nothing", () => {
    setUp();
    state().parkProject("api");
    state().selectProject("api");
    state().jumpToPane("b");
    state().closePane("api", "b");
    state().reopenClosed();
    assert.equal(state().activeProjectId, "api");
    assert.equal(isParked(state().projects[1]), true);
  });
});

describe("the supervisor and a parked project", () => {
  let stop: () => void = () => {};
  afterEach(() => stop());

  it("starts only awake terminals, and a woken project's on its conversation", async () => {
    useKeel.setState({
      ready: true,
      agents: [{
        id: "claude", name: "Claude Code", command: "claude", short: "CC", accent: "",
        session: { resume: "--resume {id}" }, bins: [], paths: [], path: "claude",
        installed: true, builtin: true,
      }],
      projects: [
        project("web", [agent("a")]),
        project("api", [agent("b"), editor("e")], { parked: { at: 1 } }),
      ],
      activeProjectId: "web",
    });
    stop = startSupervisor();
    await settle();
    assert.deepEqual(spawned().map((item) => item.id), ["a"]);

    state().wakeProject("api");
    await settle();
    const woke = spawned().find((item) => item.id === "b");
    assert.ok(woke);
    assert.equal(woke.command, 'claude --resume "chat-b"');

    calls = [];
    state().parkProject("api");
    await settle();
    state().wakeProject("api");
    await settle();
    // A new generation, so nothing the old process says can touch it.
    assert.deepEqual(spawned().map((item) => [item.id, item.generation]), [["b", 1]]);
  });
});

describe("the status tracker and a parked project", () => {
  let stop: () => void = () => {};
  beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
  afterEach(() => {
    stop();
    mock.timers.reset();
  });

  it("gives its panes no status at all", () => {
    useKeel.setState({
      ready: true,
      projects: [
        project("web", [agent("a")]),
        project("api", [agent("b")], { parked: { at: 1 } }),
      ],
      activeProjectId: "web",
      status: { b: "waiting" },
    });
    state().noteActivity("a", "spawn");
    stop = startAttentionTracking();
    mock.timers.tick(350);
    assert.ok("a" in state().status);
    assert.equal("b" in state().status, false);
  });
});

describe("parking across a restart", () => {
  it("keeps a parked project parked, and its panes out of the restore", async () => {
    useKeel.setState({
      ready: true,
      projects: [project("web", [agent("a")]), project("api", [agent("b"), agent("c")])],
      activeProjectId: "web",
    });
    state().parkProject("api");
    await state().flushPersist();
    assert.ok(saved.at(-1)?.projects[1]?.parked);

    useKeel.setState(useKeel.getInitialState());
    await state().init();
    const api = state().projects.find((item) => item.id === "api");
    assert.ok(isParked(api));
    assert.equal(api.parked.auto, undefined);
    assert.equal(api.decks[0]!.panes.b!.sessionId, "chat-b");
    assert.deepEqual(Object.keys(state().restorePanes), ["a"]);
    assert.equal(state().restoreLeft, 1);
    assert.deepEqual(state().launchParked, []);
  });

  it("loads a file from before parking: nothing parked, every project's clock started", async () => {
    disk = {
      version: 5,
      projects: [project("web", [agent("a")]), project("api", [agent("b")])],
      workspaces: [],
      sidebar: [],
      activeProjectId: "web",
      accounts: [],
    };
    const before = Date.now();
    await state().init();
    assert.equal(state().projects.some(isParked), false);
    assert.deepEqual(state().launchParked, []);
    assert.equal(state().restoreLeft, 2);
    await state().flushPersist();
    for (const item of saved.at(-1)!.projects) {
      assert.ok(typeof item.openedAt === "number" && item.openedAt >= before);
      assert.equal(item.parked, undefined);
    }
  });

  it("leaves a project untouched for two weeks asleep, but never the one in front", async () => {
    const now = Date.now();
    disk = {
      version: 5,
      projects: [
        project("web", [agent("a")], { openedAt: now - 40 * DAY }),
        project("api", [agent("b")], { openedAt: now - AUTO_PARK_AFTER_MS - DAY }),
        project("docs", [agent("c")], { openedAt: now - DAY }),
      ],
      workspaces: [],
      sidebar: [],
      activeProjectId: "web",
      accounts: [],
      screens: [],
    };
    await state().init();
    assert.deepEqual(state().launchParked, ["api"]);
    const api = state().projects.find((item) => item.id === "api");
    assert.ok(isParked(api));
    assert.equal(api.parked.auto, true);
    assert.equal(isParked(state().projects.find((item) => item.id === "web")), false);
    assert.deepEqual(Object.keys(state().restorePanes).sort(), ["a", "c"]);
  });

  it("brings a parked project's saved windows home rather than opening them", async () => {
    disk = {
      version: 5,
      projects: [
        project("web", [agent("a")]),
        project("api", [agent("b")], { parked: { at: 1 }, openedAt: 1 }),
      ],
      workspaces: [],
      sidebar: [],
      activeProjectId: "web",
      accounts: [],
      screens: [{ id: "scr", projectId: "api", deckId: "api-deck" }],
    };
    await state().init();
    assert.deepEqual(state().screens, []);
  });
});

describe("last opened", () => {
  it("is kept, but not rewritten on every visit", () => {
    useKeel.setState({ ready: true, projects: [project("web", [agent("a")], { openedAt: 1_000 })] });
    state().noteProjectOpened("web", 2_000);
    assert.equal(state().projects[0]!.openedAt, 1_000);
    state().noteProjectOpened("web", 1_000 + 2 * 60 * 60 * 1000);
    assert.equal(state().projects[0]!.openedAt, 1_000 + 2 * 60 * 60 * 1000);
  });
});
