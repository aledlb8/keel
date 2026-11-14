/**
 * Getting around, as the shortcuts and the switcher reach it.
 *
 * The store moves you; this adds what the store should not know about — the
 * toast that says a reopened agent could not get its conversation back.
 */

import { toast } from "sonner";

import { useKeel } from "./store.ts";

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
