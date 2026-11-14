/**
 * Getting words into agent panes without retyping them.
 *
 * The composers for it open from a menu or a shortcut in whichever window you
 * are in. "Send when it finishes…" writes a pane's next message ahead of time
 * (its queue is `state/followUps.ts`).
 */

import { create } from "zustand";

export type SteerDialog = { kind: "followUp"; paneId: string };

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

/** "Send when it finishes…" for one agent pane. */
export function openFollowUp(paneId: string, restore?: () => void) {
  open({ kind: "followUp", paneId }, restore);
}
