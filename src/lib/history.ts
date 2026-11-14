/**
 * Back and forward through the places you jumped between.
 *
 * F8, the switcher, a click in the sidebar and a deck's number all take you
 * somewhere; this is the way back, the way a browser has one. Only deliberate
 * jumps are visits — moving focus around inside a deck is not — so Back goes
 * to the last place you went *from*, not to the pane you clicked a second ago.
 *
 * Where you are when you leave is what gets remembered, not where you first
 * arrived: land on a deck, wander to another pane in it, jump away, and Back
 * returns you to the pane you wandered to.
 *
 * Pure. Places that have since gone are resolved as far as they still exist (a
 * closed pane's deck, a removed deck's project) or skipped.
 */

import type { Project } from "./types.ts";

export interface Place {
  projectId: string;
  deckId: string | null;
  paneId: string | null;
}

export interface History {
  entries: Place[];
  /** Where you are in `entries`; -1 before the first jump. */
  index: number;
}

/** How many places are kept; the oldest go first. */
export const HISTORY_KEPT = 50;

export function emptyHistory(): History {
  return { entries: [], index: -1 };
}

export function samePlace(a: Place | null, b: Place | null): boolean {
  if (!a || !b) return a === b;
  return a.projectId === b.projectId && a.deckId === b.deckId && a.paneId === b.paneId;
}

/** The same deck of the same project, whichever pane in it. */
function sameDeck(a: Place, b: Place): boolean {
  return a.projectId === b.projectId && a.deckId === b.deckId;
}

/** Going to `place` from `here` would change nothing you can see. */
function already(here: Place | null, place: Place): boolean {
  if (!here || here.projectId !== place.projectId) return false;
  if (place.deckId !== null && place.deckId !== here.deckId) return false;
  return place.paneId === null || place.paneId === here.paneId;
}

/**
 * Note where you are now as the current entry: it replaces the entry for the
 * same deck (you moved within it), and is added after it otherwise (you got
 * here some way history did not see). Anything ahead is dropped either way.
 */
function settle(history: History, here: Place | null): Place[] {
  const entries = history.entries.slice(0, history.index + 1);
  if (!here) return entries;
  const last = entries[entries.length - 1];
  if (last && sameDeck(last, here)) entries[entries.length - 1] = here;
  else entries.push(here);
  return entries;
}

/** A jump from `from` to `to`. Going forward again is forgotten, as in a browser. */
export function visit(
  history: History,
  from: Place | null,
  to: Place,
  cap = HISTORY_KEPT,
): History {
  const entries = settle(history, from);
  const last = entries[entries.length - 1];
  if (!last || !samePlace(last, to)) entries.push(to);
  const kept = entries.slice(Math.max(0, entries.length - cap));
  return { entries: kept, index: kept.length - 1 };
}

/**
 * One step back (-1) or forward (1) from `here`: the next place along that
 * still exists and is not where you already are. Null when there is none.
 */
export function step(
  history: History,
  delta: -1 | 1,
  here: Place | null,
  resolve: (place: Place) => Place | null,
): { history: History; place: Place } | null {
  if (history.index < 0) return null;
  // Stepping from somewhere history never saw records it first, so Forward
  // can bring you back to it.
  const last = history.entries[history.index];
  const wandered = here && last && !sameDeck(last, here);
  const entries = wandered
    ? settle(history, here)
    : here
      ? history.entries.map((entry, index) => (index === history.index ? here : entry))
      : [...history.entries];
  let index = wandered ? entries.length - 1 : history.index;
  for (index += delta; index >= 0 && index < entries.length; index += delta) {
    const target = entries[index];
    const place = target ? resolve(target) : null;
    if (!place || already(here, place)) continue;
    entries[index] = place;
    return { history: { entries, index }, place };
  }
  return null;
}

/**
 * A place as far as it still exists: a pane that moved to another deck is
 * followed there, a closed pane leaves its deck, a removed deck its project.
 * Null once the project is gone.
 */
export function resolvePlace(place: Place, projects: readonly Project[]): Place | null {
  const project = projects.find((item) => item.id === place.projectId);
  if (!project) return null;
  if (place.paneId) {
    const holder = project.decks.find((deck) => place.paneId! in deck.panes);
    if (holder) return { projectId: project.id, deckId: holder.id, paneId: place.paneId };
  }
  const deck = project.decks.find((item) => item.id === place.deckId);
  if (deck) return { projectId: project.id, deckId: deck.id, paneId: null };
  return { projectId: project.id, deckId: null, paneId: null };
}
