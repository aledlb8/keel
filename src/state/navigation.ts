/**
 * Getting around, as the shortcuts and the switcher reach it.
 *
 * The store moves you; this keeps what the store should not: which places you
 * jumped between, for Back and Forward (`lib/history.ts`); when you were last
 * at each one, for the switcher (`lib/recency.ts`); and the toast that says a
 * reopened agent could not get its conversation back.
 *
 * History lives in the main window. A window of its own hands its jumps, and
 * Back and Forward, to the main window, so there is one history.
 */

import { toast } from "sonner";

import {
  emptyHistory,
  resolvePlace,
  samePlace,
  step,
  visit,
  type History,
  type Place,
} from "../lib/history.ts";
import { askMain, inScreen, runsInMain } from "../lib/mirror.ts";
import { isParked } from "../lib/parking.ts";
import { Recency } from "../lib/recency.ts";
import {
  MAIN_WINDOW,
  displayAt,
  displaysInOrder,
  mainDeckOf,
  sameDisplay,
  screenOfDeck,
  windowOfDeck,
} from "../lib/screens.ts";
import { listPanes } from "../lib/tree.ts";
import { displays, focusWindow, windowBounds } from "../lib/windows.ts";
import { deckOfPane, useKeel, type KeelState } from "./store.ts";

/** When you were last at each pane, deck and project, this session. */
export const recency = new Recency();

/** Where the keyboard is: a screen's focused pane when one has it, else the main window's. */
export function whereYouAre(state: KeelState): {
  projectId: string | null;
  deckId: string | null;
  paneId: string | null;
} {
  const focus = state.windowFocus;
  if (focus && focus.label !== MAIN_WINDOW && focus.paneId) {
    const paneId = focus.paneId;
    const project = state.projects.find((item) => deckOfPane(item, paneId));
    const deck = project ? deckOfPane(project, paneId) : null;
    if (project && deck) return { projectId: project.id, deckId: deck.id, paneId };
  }
  const project = state.projects.find((item) => item.id === state.activeProjectId) ?? null;
  const deck = mainDeckOf(project, state.screens);
  const paneId =
    deck?.focused && listPanes(deck.tree).includes(deck.focused) ? deck.focused : null;
  return { projectId: project?.id ?? null, deckId: deck?.id ?? null, paneId };
}

/**
 * Keep `recency` current: every time the pane, deck or project you are at
 * changes — however it changed — it is stamped. Returns the teardown.
 */
export function startRecencyTracking(): () => void {
  let last = "";
  const note = (state: KeelState) => {
    const here = whereYouAre(state);
    const key = `${here.projectId}\n${here.deckId}\n${here.paneId}`;
    if (key === last) return;
    last = key;
    const now = Date.now();
    recency.touch("project", [here.projectId], now);
    recency.touch("deck", [here.deckId], now);
    recency.touch("pane", [here.paneId], now);
  };
  note(useKeel.getState());
  return useKeel.subscribe(note);
}

// ---- Back and forward --------------------------------------------------------

let history: History = emptyHistory();

/** Start history over, as a fresh launch does. */
export function forgetHistory(): void {
  history = emptyHistory();
}

/** Where you are now, as history records it. */
function here(): Place | null {
  const place = whereYouAre(useKeel.getState());
  return place.projectId ? { ...place, projectId: place.projectId } : null;
}

function placeOfPane(paneId: string): Place | null {
  for (const project of useKeel.getState().projects) {
    const deck = deckOfPane(project, paneId);
    if (deck) return { projectId: project.id, deckId: deck.id, paneId };
  }
  return null;
}

function record(from: Place | null, to: Place | null) {
  if (!to || samePlace(from, to)) return;
  history = visit(history, from, to);
}

/**
 * Make a deliberate jump: `go` moves you, and the place you left and the one
 * you reached (`arrived`, or wherever you are after `go`) become a visit.
 */
function travel(go: () => void, arrived: () => Place | null = here): void {
  const from = here();
  go();
  record(from, arrived());
}

/**
 * In a window of its own, have the main window make the jump `name` instead:
 * it keeps the history, and the actions a mirror sends it return nothing to
 * tell where they landed. True when it was handed over.
 */
function handedToMain(name: string, args: unknown[]): boolean {
  if (!inScreen()) return false;
  askMain(name, args);
  return true;
}

/** Go to a pane wherever it lives — its project, its deck, its window. */
export function jumpTo(paneId: string): boolean {
  if (handedToMain("jumpTo", [paneId])) return true;
  let moved = false;
  travel(
    () => {
      moved = useKeel.getState().jumpToPane(paneId);
    },
    () => (moved ? placeOfPane(paneId) : null),
  );
  return moved;
}

/** Go to the agent that has waited longest. Returns its pane, if any. */
export function jumpToNextWaiting(): string | null {
  if (handedToMain("jumpToNextWaiting", [])) return null;
  let paneId: string | null = null;
  travel(
    () => {
      paneId = useKeel.getState().jumpToNextWaiting();
    },
    () => (paneId ? placeOfPane(paneId) : null),
  );
  return paneId;
}

/** A pane, the way a sidebar row reaches it: its project, then focus on it. */
export function goToPane(projectId: string, paneId: string): void {
  if (handedToMain("jumpTo", [paneId])) return;
  travel(
    () => {
      const state = useKeel.getState();
      state.selectProject(projectId);
      state.focusPane(projectId, paneId);
    },
    () => placeOfPane(paneId),
  );
}

export function goToDeck(projectId: string, deckId: string): void {
  if (handedToMain("goToDeck", [projectId, deckId])) return;
  travel(
    () => {
      const state = useKeel.getState();
      state.selectProject(projectId);
      state.selectDeck(projectId, deckId);
    },
    () => {
      const deck = useKeel
        .getState()
        .projects.find((item) => item.id === projectId)
        ?.decks.find((item) => item.id === deckId);
      return deck ? { projectId, deckId, paneId: deck.focused } : null;
    },
  );
}

export function goToProject(projectId: string): void {
  if (handedToMain("goToProject", [projectId])) return;
  travel(() => useKeel.getState().selectProject(projectId));
}

export function goToWorkspace(workspaceId: string): void {
  if (handedToMain("goToWorkspace", [workspaceId])) return;
  travel(() => useKeel.getState().selectWorkspace(workspaceId));
}

/** Arrive at a place history gave back, without counting it as a new jump. */
function arrive(place: Place): string | null {
  const state = useKeel.getState();
  if (place.paneId && state.jumpToPane(place.paneId)) return place.paneId;
  state.selectProject(place.projectId);
  if (place.deckId) state.selectDeck(place.projectId, place.deckId);
  return null;
}

/**
 * One step back (-1) or forward (1) through the places you jumped between.
 * Returns the pane to put the caret in, if the place was a pane.
 */
function walk(delta: -1 | 1): string | null {
  const projects = useKeel.getState().projects;
  const next = step(history, delta, here(), (place) => resolvePlace(place, projects));
  if (!next) return null;
  history = next.history;
  return arrive(next.place);
}

function canWalk(delta: -1 | 1): boolean {
  const projects = useKeel.getState().projects;
  return step(history, delta, here(), (place) => resolvePlace(place, projects)) !== null;
}

/** There is somewhere to go back to. Only known in the main window. */
export function canGoBack(): boolean {
  return inScreen() || canWalk(-1);
}

export function canGoForward(): boolean {
  return inScreen() || canWalk(1);
}

export function goBack(): string | null {
  return handedToMain("goBack", []) ? null : walk(-1);
}

export function goForward(): string | null {
  return handedToMain("goForward", []) ? null : walk(1);
}

/**
 * Asked from another window: whichever window now shows the place comes
 * forward. A deck on a screen brings its own window forward already; anything
 * else is in the main window.
 */
function comeForward(deckId?: string) {
  if (deckId && screenOfDeck(useKeel.getState().screens, deckId)) return;
  void focusWindow(MAIN_WINDOW).catch(() => {});
}

runsInMain("goBack", () => walk(-1));
runsInMain("goForward", () => walk(1));
runsInMain("jumpTo", (paneId: string) => jumpTo(paneId));
runsInMain("jumpToNextWaiting", () => jumpToNextWaiting());
runsInMain("goToDeck", (projectId: string, deckId: string) => {
  goToDeck(projectId, deckId);
  comeForward(deckId);
});
runsInMain("goToProject", (projectId: string) => {
  goToProject(projectId);
  comeForward();
});
runsInMain("goToWorkspace", (workspaceId: string) => {
  goToWorkspace(workspaceId);
  comeForward();
});
runsInMain("reopenClosed", (entryId: string | null) => reopenClosed(entryId ?? undefined));

/**
 * Send a deck to the next monitor along, left to right and wrapping: onto the
 * window already there, home to the main window if that is there, or into a
 * new window filling it.
 */
export async function sendDeckToNextScreen(deckId: string): Promise<void> {
  const [monitors, places] = await Promise.all([displays(), windowBounds()]);
  const ordered = displaysInOrder(monitors);
  if (ordered.length < 2) {
    toast("There is no other screen to send it to");
    return;
  }
  const state = useKeel.getState();
  const bounds = places.get(windowOfDeck(state.screens, deckId));
  const here = bounds ? displayAt(ordered, bounds) : null;
  const index = here ? ordered.findIndex((display) => sameDisplay(display, here)) : -1;
  const next = ordered[(index + 1) % ordered.length];
  if (next) state.showDeckOn(deckId, next.name);
}

/**
 * Reopen the most recently closed pane or deck, or the entry `entryId`, and go
 * to it. Returns the pane to put the caret in, or null when nothing reopened.
 */
export function reopenClosed(entryId?: string): string | null {
  if (handedToMain("reopenClosed", [entryId ?? null])) return null;
  const from = here();
  const reopened = useKeel.getState().reopenClosed(entryId);
  if (!reopened) {
    if (!entryId) toast("Nothing closed to reopen");
    return null;
  }
  const first = reopened.paneIds[0];
  if (first) record(from, placeOfPane(first));
  const project = useKeel.getState().projects.find((item) => item.id === reopened.projectId);
  if (isParked(project)) {
    // Reopening into a parked project wakes nothing: it is shown asleep, with
    // what came back waiting among the rest.
    const fresh =
      reopened.fresh === 0
        ? ""
        : reopened.fresh === 1
          ? " One agent starts a new conversation: its old one was never captured."
          : ` ${reopened.fresh} agents start new conversations: theirs were never captured.`;
    toast(`Reopened in ${project.name}, which is parked`, {
      description: `${reopened.paneIds.length === 1 ? "It starts" : "They start"} when you wake the project.${fresh}`,
    });
  } else if (reopened.fresh === 1 && reopened.paneIds.length === 1) {
    toast("Reopened in a new conversation", {
      description: "Its old conversation was never captured.",
    });
  } else if (reopened.fresh === 1) {
    toast("1 agent started a new conversation", {
      description: "Its old conversation was never captured.",
    });
  } else if (reopened.fresh > 1) {
    toast(`${reopened.fresh} agents started new conversations`, {
      description: "Their old conversations were never captured.",
    });
  }
  return reopened.paneIds[0] ?? null;
}
