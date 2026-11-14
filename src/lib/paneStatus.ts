/**
 * Which pane states need you, and how loud each one is.
 *
 * Three states mean an agent is waiting on you: it asked something
 * (`waiting`), its turn stopped on an error (`failed`), or it finished and you
 * have not been back (`done`). A blocked agent makes no progress until you
 * answer, so it comes first; a failed one has stopped too; a finished one can
 * wait its turn. F8, the island, the board and the deck pills all read this
 * one order.
 */

import type { PaneStatus } from "./types.ts";

export type NeedsYou = "waiting" | "failed" | "done";

const NEEDS_YOU_RANK: Record<NeedsYou, number> = { waiting: 0, failed: 1, done: 2 };

export function needsYou(status: PaneStatus | undefined): status is NeedsYou {
  return status === "waiting" || status === "failed" || status === "done";
}

/** Lower goes first. */
export function needsYouRank(status: NeedsYou): number {
  return NEEDS_YOU_RANK[status];
}

/** The most urgent state among `statuses` that needs you, or null when none does. */
export function mostUrgent(statuses: Iterable<PaneStatus | undefined>): NeedsYou | null {
  let best: NeedsYou | null = null;
  for (const status of statuses) {
    if (needsYou(status) && (best === null || NEEDS_YOU_RANK[status] < NEEDS_YOU_RANK[best])) {
      best = status;
    }
  }
  return best;
}

/** What it says after an agent's name: "Claude needs input". */
export function needsYouPhrase(status: NeedsYou): string {
  return status === "waiting"
    ? "needs input"
    : status === "failed"
      ? "stopped on an error"
      : "finished";
}

/** Any state worth a dot on a deck or project. Never "idle". */
export type Attention = Exclude<PaneStatus, "idle">;

/**
 * Loudest first, for the one dot that sums up a deck or a project. Work under
 * way outranks a finish you have not seen, but not an agent that has stopped
 * and needs you.
 */
export const ATTENTION_RANK: Record<Attention, number> = {
  waiting: 4,
  failed: 3,
  working: 2,
  done: 1,
};

/** The louder of the two. */
export function louder(best: Attention | null, next: Attention | null): Attention | null {
  if (next === null) return best;
  if (best === null) return next;
  return ATTENTION_RANK[next] > ATTENTION_RANK[best] ? next : best;
}
