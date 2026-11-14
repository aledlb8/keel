/**
 * What the main window puts you in front of: the project in front, the deck
 * it shows, and that deck's focused pane — as the canvas draws them.
 *
 * The menu bar, the main window's shortcuts and the switcher all act on "this
 * pane" and "this deck", so they share this one answer and agree with what is
 * on screen. A parked project's terminals are not drawn (`asleepView`): there
 * the deck is its editors alone, and only an editor can be the pane keys and
 * menus act on — never a terminal you cannot see, which splitting would wake
 * with its whole project and closing would close unseen.
 */

import { drawnDeck } from "./parking.ts";
import { mainDeckOf } from "./screens.ts";
import { listPanes } from "./tree.ts";
import type { Deck, Project, Screen } from "./types.ts";

export interface InFront {
  project: Project | null;
  /** The deck the main window shows, as kept: deck actions name it by id. */
  deck: Deck | null;
  /** That deck as drawn: a parked project's without its terminals. */
  drawn: Deck | null;
  /** The pane keys and menus act on: the drawn deck's focused pane, if any. */
  focused: string | null;
}

export function inFrontOf(view: {
  projects: readonly Project[];
  activeProjectId: string | null;
  screens: readonly Screen[];
}): InFront {
  const project = view.projects.find((item) => item.id === view.activeProjectId) ?? null;
  const deck = mainDeckOf(project, view.screens);
  const drawn = project && deck ? drawnDeck(project, deck) : null;
  const focused =
    drawn?.focused && listPanes(drawn.tree).includes(drawn.focused) ? drawn.focused : null;
  return { project, deck, drawn, focused };
}
