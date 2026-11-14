/**
 * Whether Keel may type into a pane on your behalf — a queued follow-up,
 * "Send to agent", "Send to several panes", a first prompt, a hand-off, the
 * Telegram agent — and, when not, why, in words for a toast or a tool result.
 *
 * A pane saved as an agent pane is only one while the agent CLI has been
 * seen running in it, this shell generation (`agentSeen`). One that never
 * started (not on PATH, removed by an update) or quit before the process
 * watcher looked still wears the agent's name and looks idle, but what is
 * typed there goes to the shell — and a shell without bracketed paste runs
 * each line it is given, a pasted diff included.
 */

import { runsAgent } from "../lib/terminalKeys.ts";
import type { Pane } from "../lib/types.ts";
import { agentSeen, deckOfPane, draftSince, useKeel } from "./store.ts";

function paneOf(paneId: string): Pane | null {
  for (const project of useKeel.getState().projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (pane) return pane;
  }
  return null;
}

/**
 * The pane is saved as running an agent, but no agent CLI has been seen in
 * its shell since it started (or since the last one exited). Nothing may be
 * typed there: it would go to the shell.
 */
export function agentMissing(paneId: string): boolean {
  const pane = paneOf(paneId);
  if (!pane || !runsAgent(pane, paneId in useKeel.getState().exited)) return false;
  return !agentSeen(paneId);
}

function agentName(pane: Pane | null): string {
  const agents = useKeel.getState().agents;
  return agents.find((agent) => agent.id === pane?.agentId)?.name ?? pane?.agentId ?? "the agent";
}

/** Why nothing was typed into a pane whose agent is missing, as a toast's description. */
export function missingAgentReason(paneId: string): string {
  return `Keel hasn't seen ${agentName(paneOf(paneId))} running in that terminal: it may not have started, or it exited. Typed into the shell, each line would run as a command.`;
}

/**
 * Why the Telegram agent's `send_to_pane` must not type into `paneId` now,
 * or null when it may. Besides a missing agent: messages queued for the end
 * of its turn, which a message typed now would jump; and a draft you are
 * writing in its prompt, which it would be sent along with. A pane asking a
 * question is answered, not written to, so only a missing agent stops that.
 */
export function sendToPaneRefusal(paneId: string): string | null {
  const pane = paneOf(paneId);
  if (!pane) return null;
  const title = pane.title || paneId;
  if (agentMissing(paneId)) {
    return `Nothing was typed: ${title} isn't running ${agentName(pane)}. Keel hasn't seen it start, or it exited, and in a shell each line would run as a command.`;
  }
  const state = useKeel.getState();
  if (state.status[paneId] === "waiting") return null;
  const queued = state.followUps[paneId]?.items.length ?? 0;
  if (queued > 0) {
    return `Nothing was typed: ${title} has ${queued === 1 ? "a message" : `${queued} messages`} queued for when its turn ends, and this would go ahead of ${queued === 1 ? "it" : "them"}.`;
  }
  if (draftSince(paneId) !== null) {
    return `Nothing was typed: the user is part-way through writing in ${title}'s prompt, and this would be sent along with their words.`;
  }
  return null;
}
