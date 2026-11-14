/**
 * Which pane you are typing into, as agent priority sees it.
 *
 * Agents run below your own programs (`src-tauri/src/priority.rs`) except in
 * the one pane you are in front of: the focused pane of the Keel window that
 * has the keyboard. In the main window that is the pane its menus and keys act
 * on (`inFrontOf`); in a screen, its deck's focused pane. The agent board is
 * read, not typed into, so while it has focus — or while no Keel window does,
 * which is exactly when you are working in something else — no pane is in
 * front. Only a terminal counts: an editor runs nothing.
 *
 * Pure. `state/priority.ts` tells Rust whenever the answer changes.
 */

import { inFrontOf } from "./inFront.ts";
import { isParked } from "./parking.ts";
import type { AgentPriority } from "./settings.ts";
import { screenIdOf } from "./screens.ts";
import { listPanes } from "./tree.ts";
import type { Project, Screen } from "./types.ts";

export interface FocusView {
  projects: readonly Project[];
  activeProjectId: string | null;
  screens: readonly Screen[];
  /** The Keel window other than the main one that has the keyboard, as reported. */
  windowFocus: { label: string; paneId: string | null } | null;
  /** The main window has the keyboard. */
  mainFocused: boolean;
}

export function paneInFront(view: FocusView): string | null {
  if (view.mainFocused) {
    const { drawn, focused } = inFrontOf(view);
    return focused && drawn && !drawn.panes[focused]?.editor ? focused : null;
  }
  const label = view.windowFocus?.label;
  const screenId = label ? screenIdOf(label) : null;
  const screen = screenId ? view.screens.find((item) => item.id === screenId) : undefined;
  if (!screen) return null;
  const project = view.projects.find((item) => item.id === screen.projectId);
  if (!project || isParked(project)) return null;
  const deck = project.decks.find((item) => item.id === screen.deckId);
  const focused = deck?.focused;
  if (!deck || !focused || !listPanes(deck.tree).includes(focused)) return null;
  return deck.panes[focused]?.editor ? null : focused;
}

/**
 * What Rust is told. The pane in front only matters in the background mode;
 * in the others it is left out, so moving focus about wakes nothing there.
 */
export function priorityRequest(
  mode: AgentPriority,
  front: string | null,
): { mode: AgentPriority; front: string | null } {
  return { mode, front: mode === "background" ? front : null };
}
