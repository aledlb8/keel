/**
 * Getting around, as the shortcuts and the switcher reach it.
 *
 * The store moves you; this adds what the store should not know about — the
 * toast that says a reopened agent could not get its conversation back.
 */

import { toast } from "sonner";

import { Recency } from "../lib/recency.ts";
import {
  MAIN_WINDOW,
  displayAt,
  displaysInOrder,
  mainDeckOf,
  sameDisplay,
  windowOfDeck,
} from "../lib/screens.ts";
import { listPanes } from "../lib/tree.ts";
import { displays, windowBounds } from "../lib/windows.ts";
import { deckOfPane, useKeel, type KeelState } from "./store.ts";

/** When you were last at each pane, deck and project, this session. */
export const recency = new Recency();

/** Where the keyboard is: a screen's focused pane when one has it, else the main window's. */
function whereYouAre(state: KeelState): {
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
  const reopened = useKeel.getState().reopenClosed(entryId);
  if (!reopened) {
    if (!entryId) toast("Nothing closed to reopen");
    return null;
  }
  if (reopened.fresh === 1 && reopened.paneIds.length === 1) {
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
