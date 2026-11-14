import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mockIPC } from "@tauri-apps/api/mocks";

import { listPanes } from "./tree.ts";
import { poppedOutHome } from "./screens.ts";
import type { Deck, Display, Pane, Project, Screen, WindowBounds } from "./types.ts";
import { deckOfPane, useKeel } from "../state/store.ts";
import { useWorkspace } from "../state/workspace.ts";

const state = useKeel.getState;

function agent(id: string): Pane {
  return {
    id,
    agentId: "claude",
    accountId: null,
    resumeAgent: true,
    sessionId: `chat-${id}`,
    sessionReady: true,
    title: `Agent ${id}`,
    cwd: null,
  };
}

function deck(id: string, paneIds: string[]): Deck {
  return {
    id,
    name: id,
    tree:
      paneIds.length === 0
        ? null
        : paneIds.length === 1
          ? { kind: "pane", id: paneIds[0]! }
          : {
              kind: "split",
              id: `split-${id}`,
              direction: "row",
              children: paneIds.map((paneId) => ({ kind: "pane", id: paneId })),
              sizes: paneIds.map(() => 1 / paneIds.length),
            },
    panes: Object.fromEntries(paneIds.map((paneId) => [paneId, agent(paneId)])),
    focused: paneIds[0] ?? null,
    zoomed: null,
  };
}

function project(id: string, decks: Deck[], extra: Partial<Project> = {}): Project {
  return {
    id,
    name: id,
    path: `/code/${id}`,
    collapsed: false,
    activeDeckId: decks[0]?.id ?? null,
    decks,
    ...extra,
  };
}

function display(name: string, x: number): Display {
  return {
    name,
    x,
    y: 0,
    width: 1920,
    height: 1080,
    workX: x,
    workY: 0,
    workWidth: 1920,
    workHeight: 1040,
    scale: 1,
    primary: x === 0,
  };
}

/** A window filling monitor `x`. */
function on(x: number): WindowBounds {
  return { x: x + 10, y: 10, width: 1800, height: 1000, maximized: false, monitor: null };
}

const settle = async () => {
  for (let index = 0; index < 5; index++) await new Promise((resolve) => setTimeout(resolve, 0));
};

let calls: { cmd: string; payload: unknown }[] = [];
let monitors: Display[] = [];
let places: [string, WindowBounds][] = [];
let asked: string[] = [];

function called(cmd: string): unknown[] {
  return calls.filter((call) => call.cmd === cmd).map((call) => call.payload);
}

function killed(): string[] {
  return called("pty_kill").map((payload) => (payload as { id: string }).id);
}

function closedWindows(): string[] {
  return called("screen_close").map((payload) => (payload as { id: string }).id);
}

function paneHome(paneId: string): string | null {
  for (const item of state().projects) {
    const found = deckOfPane(item, paneId);
    if (found) return found.id;
  }
  return null;
}

beforeEach(() => {
  calls = [];
  monitors = [display("A", 0), display("B", 1920), display("C", 3840)];
  places = [];
  asked = [];
  Object.assign(globalThis, {
    window: {
      confirm: (message: string) => {
        asked.push(message);
        return true;
      },
    },
  });
  useKeel.setState(useKeel.getInitialState());
  mockIPC((cmd, payload) => {
    calls.push({ cmd, payload });
    if (cmd === "detect_agents") return [];
    if (cmd === "displays") return monitors;
    if (cmd === "window_bounds") return places;
    return null;
  });
});

/**
 * Pane `a` popped out of deck `one` into a window of its own, on the made-up
 * deck `pop`; `b` stays behind on `one`.
 */
function poppedOut(screens: Screen[] = []) {
  useKeel.setState({
    ready: true,
    projects: [project("web", [deck("one", ["b"]), deck("two", ["c"]), deck("pop", ["a"])])],
    activeProjectId: "web",
    screens: [{ id: "pip", projectId: "web", deckId: "pop", returnTo: "one" }, ...screens],
  });
}

describe("closing a popped-out pane's deck", () => {
  it("sends the pane home still running, and lists nothing as closed", () => {
    poppedOut();
    state().removeDeck("web", "pop");
    assert.deepEqual(state().screens, []);
    assert.deepEqual(closedWindows(), ["pip"]);
    assert.equal(paneHome("a"), "one");
    assert.deepEqual(listPanes(state().projects[0]!.decks.find((item) => item.id === "one")!.tree).sort(), ["a", "b"]);
    assert.equal(state().projects[0]!.decks.some((item) => item.id === "pop"), false);
    assert.deepEqual(killed(), []);
    assert.deepEqual(state().closed, []);
  });

  it("does not ask, from a menu or the overview, since nothing is closed", async () => {
    poppedOut();
    await useWorkspace.getState().removeDeckSafely("web", "pop", true);
    assert.deepEqual(asked, []);
    assert.equal(paneHome("a"), "one");
    assert.deepEqual(killed(), []);
  });

  it("closes it like any deck when there is no home to go back to", () => {
    // The deck it came from is in a window of its own too.
    poppedOut([{ id: "big", projectId: "web", deckId: "one" }]);
    assert.equal(poppedOutHome(state().screens, state().projects, "pop"), null);
    state().removeDeck("web", "pop");
    assert.equal(paneHome("a"), null);
    assert.deepEqual(killed(), ["a"]);
    assert.equal(state().closed[0]?.kind, "deck");
  });

  it("still closes an ordinary deck's terminals, and lists them", () => {
    poppedOut();
    state().removeDeck("web", "two");
    assert.deepEqual(killed(), ["c"]);
    assert.equal(state().closed.length, 1);
    // The popped-out window is left alone.
    assert.equal(state().screens.length, 1);
  });
});

describe("sending a deck to a monitor that has a screen on it", () => {
  /** The main window on A, deck `two` on B, deck `three` on C. */
  function twoScreens(extra: Partial<Project> = {}) {
    useKeel.setState({
      ready: true,
      projects: [
        project("web", [deck("one", ["b"]), deck("two", ["c"]), deck("three", ["d"]), deck("pop", ["a"])], extra),
      ],
      activeProjectId: "web",
      screens: [
        { id: "s1", projectId: "web", deckId: "two" },
        { id: "s2", projectId: "web", deckId: "three" },
      ],
    });
    places = [["main", on(0)], ["screen-s1", on(1920)], ["screen-s2", on(3840)]];
  }

  it("shows it there, closes its old window, and sends what was there to the main window", async () => {
    twoScreens();
    state().sendDeckToward("screen-s1", "two", "right");
    await settle();
    assert.deepEqual(state().screens.map((item) => [item.id, item.deckId]), [["s2", "two"]]);
    assert.deepEqual(closedWindows(), ["s1"]);
    // `three` is a deck of the main window again; nothing was stopped.
    assert.equal(state().screens.some((item) => item.deckId === "three"), false);
    assert.deepEqual(killed(), []);
    assert.deepEqual(called("window_focus"), [{ label: "screen-s2" }]);
  });

  it("takes a popped-out pane's deck along, still going home when that window closes", async () => {
    twoScreens();
    useKeel.setState({
      screens: [
        { id: "s1", projectId: "web", deckId: "pop", returnTo: "one" },
        { id: "s2", projectId: "web", deckId: "three" },
      ],
    });
    state().showDeckOn("pop", "C");
    await settle();
    assert.deepEqual(state().screens, [{ id: "s2", projectId: "web", deckId: "pop", returnTo: "one" }]);
    assert.deepEqual(closedWindows(), ["s1"]);
    assert.equal(paneHome("a"), "pop");
    assert.deepEqual(killed(), []);
    assert.deepEqual(state().closed, []);

    state().closeScreen("s2");
    assert.equal(paneHome("a"), "one");
    assert.equal(state().projects[0]!.decks.some((item) => item.id === "pop"), false);
  });

  it("never puts a parked project's deck on a screen", async () => {
    useKeel.setState({
      ready: true,
      projects: [
        project("web", [deck("one", ["b"]), deck("two", ["c"])]),
        project("api", [deck("sleepy", ["z"])], { parked: { at: 1 } }),
      ],
      activeProjectId: "api",
      screens: [{ id: "s1", projectId: "web", deckId: "two" }],
    });
    places = [["main", on(0)], ["screen-s1", on(1920)]];
    const before = structuredClone(state().screens);

    // The send-deck shortcut and the switcher, toward the screen and toward a free monitor.
    state().sendDeckToward("main", "sleepy", "right");
    state().showDeckOn("sleepy", "C");
    // A screen's own deck menu.
    state().showOnScreen("s1", "sleepy");
    await settle();
    assert.deepEqual(state().screens, before);
    assert.deepEqual(called("screen_open"), []);
    assert.deepEqual(closedWindows(), []);

    // Toward the main window's monitor it is simply the deck in front there.
    useKeel.setState({ activeProjectId: "web" });
    state().showDeckOn("sleepy", "A");
    await settle();
    assert.equal(state().activeProjectId, "api");
    assert.deepEqual(state().screens, before);
  });

  it("from the main window, puts it on that screen and the main window moves on", async () => {
    twoScreens();
    state().showDeckOn("one", "C");
    await settle();
    assert.deepEqual(state().screens.map((item) => [item.id, item.deckId]), [["s1", "two"], ["s2", "one"]]);
    assert.deepEqual(closedWindows(), []);
    assert.equal(state().projects[0]!.activeDeckId, "three");
  });
});
