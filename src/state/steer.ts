/**
 * Getting words into agent panes without retyping them.
 *
 * Two composers share this: "Send to agent…" (a reference to what you are
 * looking at, and a note) and "Send when it finishes…" (a pane's follow-up
 * queue, `state/followUps.ts`). Each opens from a menu or a shortcut in
 * whichever window you are in; the typing itself is done by the main window,
 * which can reach a pane wherever it is drawn — another window, or a deck
 * that is not on screen — the way hand-off and the Telegram agent do
 * (`terminalType`).
 *
 * Also here: which agent you were in last, so a composer starts on it.
 */

import { toast } from "sonner";
import { create } from "zustand";

import { focusTerminal } from "@/components/Island";
import { terminalType } from "@/components/TerminalSurface";
import type { AgentRef } from "@/lib/agentMessage";
import { lookingAt } from "@/lib/island";
import { askMain, inScreen, runsInMain } from "@/lib/mirror";
import { runsAgent } from "@/lib/terminalKeys";
import { deckOfPane, useKeel } from "@/state/store";

export type SteerDialog =
  | { kind: "send"; projectId: string; refs: AgentRef[] }
  | { kind: "followUp"; paneId: string };

interface SteerState {
  dialog: SteerDialog | null;
  /** Counts openings, so each starts from a clean composer. */
  serial: number;
  /** Put the keyboard back where it was when the composer opened. */
  restore: (() => void) | null;
}

export const useSteer = create<SteerState>(() => ({ dialog: null, serial: 0, restore: null }));

/** Where the keyboard is now, as something to go back to. */
function rememberFocus(): () => void {
  const element = document.activeElement;
  return () => {
    if (element instanceof HTMLElement && element.isConnected) element.focus();
  };
}

/**
 * Open a composer. Called from a menu, it waits for the menu to close and
 * hand focus back first, so that is where focus returns to afterwards.
 */
function open(dialog: SteerDialog, restore?: () => void) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      useSteer.setState((state) => ({
        dialog,
        serial: state.serial + 1,
        restore: restore ?? rememberFocus(),
      }));
    }),
  );
}

export function closeSteer() {
  const { restore } = useSteer.getState();
  useSteer.setState({ dialog: null, restore: null });
  if (restore) requestAnimationFrame(restore);
}

/** The project whose folder the files and git panels are showing. */
export function projectAt(root: string | null): string | null {
  if (!root) return null;
  const state = useKeel.getState();
  const matches = state.projects.filter((project) => project.path === root);
  return (
    matches.find((project) => project.id === state.activeProjectId)?.id ?? matches[0]?.id ?? null
  );
}

/** "Send to agent…" with what you are looking at. */
export function openSendToAgent(
  projectId: string | null,
  refs: AgentRef[],
  restore?: () => void,
) {
  if (!projectId || refs.length === 0) return;
  open({ kind: "send", projectId, refs }, restore);
}

/** "Send when it finishes…" for one agent pane. */
export function openFollowUp(paneId: string, restore?: () => void) {
  open({ kind: "followUp", paneId }, restore);
}

// ---- Which agent you were in last ------------------------------------------

/** When each agent pane last had the keyboard, in this window's view of it. */
const lastFocused: Record<string, number> = {};

export function focusHistory(): Record<string, number> {
  return lastFocused;
}

/** Follow which terminal has the keyboard, here and in other windows. */
export function startFocusHistory(): () => void {
  let seen: (string | null)[] = [];
  const note = () => {
    const state = useKeel.getState();
    const now = [lookingAt(state.projects, state.activeProjectId), state.windowFocus?.paneId ?? null];
    for (const paneId of now) {
      if (paneId && !seen.includes(paneId)) lastFocused[paneId] = Date.now();
    }
    seen = now;
  };
  note();
  return useKeel.subscribe((state, previous) => {
    if (
      state.projects !== previous.projects ||
      state.activeProjectId !== previous.activeProjectId ||
      state.windowFocus !== previous.windowFocus
    ) {
      note();
    }
  });
}

// ---- Typing -------------------------------------------------------------------

function paneOf(paneId: string) {
  const state = useKeel.getState();
  for (const project of state.projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (pane) return { project, pane };
  }
  return null;
}

/**
 * Type a message into an agent pane. `send` submits it; `insert` leaves it in
 * the prompt and gives that pane the keyboard, to go on writing.
 */
export async function deliverMessage(
  paneId: string,
  text: string,
  mode: "send" | "insert",
): Promise<void> {
  if (inScreen()) {
    askMain("steer:deliver", [paneId, text, mode]);
    return;
  }
  const found = paneOf(paneId);
  if (!found || !runsAgent(found.pane, paneId in useKeel.getState().exited)) {
    toast.error("That agent isn't running any more");
    return;
  }
  const typed = await terminalType(paneId, text, mode === "send");
  if (!typed) {
    toast.error(`Couldn't type into ${found.pane.title}`, { description: "Its terminal isn't ready yet." });
    return;
  }
  if (mode === "insert") {
    useKeel.getState().jumpToPane(paneId);
    focusTerminal(paneId);
  }
}

runsInMain("steer:deliver", (paneId: string, text: string, mode: "send" | "insert") =>
  deliverMessage(paneId, text, mode),
);
