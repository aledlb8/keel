/**
 * What the agent board lists, and under which heading.
 *
 * Every agent pane, grouped by what it needs from you: waiting on you first
 * (in F8's order), then working, then idle, then exited. An agent whose
 * process is gone — its shell exited, or the CLI quit back to the prompt — is
 * exited, not idle: nothing will happen there until you start it again.
 */

import { paneRefs, type PaneRef } from "./island.ts";
import { needsYou, needsYouRank } from "./paneStatus.ts";
import { screenOfDeck } from "./screens.ts";
import type { PaneStatus, Project, Screen } from "./types.ts";

export interface BoardRow extends PaneRef {
  status: PaneStatus;
  /** When it started waiting on you, if it is. */
  since: number | null;
  /** In a window of its own, rather than the main window. */
  away: boolean;
}

export interface BoardGroup {
  title: "Waiting on you" | "Working" | "Idle" | "Exited";
  rows: BoardRow[];
}

export function boardGroups(
  projects: Project[],
  status: Record<string, PaneStatus>,
  doneAt: Record<string, number>,
  exited: Record<string, true>,
  screens: readonly Screen[],
): BoardGroup[] {
  const running = new Map<string, boolean>();
  for (const project of projects) {
    for (const deck of project.decks) {
      for (const pane of Object.values(deck.panes)) running.set(pane.id, pane.resumeAgent);
    }
  }

  const groups: Record<BoardGroup["title"], BoardRow[]> = {
    "Waiting on you": [],
    Working: [],
    Idle: [],
    Exited: [],
  };
  for (const ref of paneRefs(projects)) {
    if (ref.agentId === null) continue;
    const row: BoardRow = {
      ...ref,
      status: status[ref.paneId] ?? "idle",
      since: doneAt[ref.paneId] ?? null,
      away: screenOfDeck(screens, ref.deckId) !== null,
    };
    const gone = ref.paneId in exited || running.get(ref.paneId) === false;
    groups[
      gone
        ? "Exited"
        : needsYou(row.status)
          ? "Waiting on you"
          : row.status === "working"
            ? "Working"
            : "Idle"
    ].push(row);
  }
  groups["Waiting on you"].sort((a, b) =>
    (needsYou(a.status) ? needsYouRank(a.status) : 0) -
      (needsYou(b.status) ? needsYouRank(b.status) : 0) ||
    (a.since ?? 0) - (b.since ?? 0),
  );

  return (Object.keys(groups) as BoardGroup["title"][])
    .map((title) => ({ title, rows: groups[title] }))
    .filter((group) => group.rows.length > 0);
}
