/**
 * Agent priority, from the main window's side.
 *
 * Rust lowers every pane's processes below your own programs, except the pane
 * you are typing into (`src-tauri/src/priority.rs`). It needs two things only
 * the windows know: the preference, and which pane that is (`paneInFront`).
 * This tells it whenever either changes — every focus move, every window
 * gaining or losing the keyboard — and Rust lets a burst of them settle
 * before it touches a process.
 */

import { paneInFront, priorityRequest } from "../lib/agentPriority.ts";
import { invoke } from "../lib/invoke.ts";
import { useKeel } from "./store.ts";

/** Main window only, once. Returns the teardown. */
export function startAgentPriority(): () => void {
  let sent: string | null = null;
  let seen: unknown[] = [];

  /** `windowMoved`: this window gained or lost the keyboard, which the store does not hold. */
  const sync = (windowMoved: boolean) => {
    const state = useKeel.getState();
    if (!state.ready) return;
    // The store changes many times a second; only these can move the answer.
    const inputs = [
      state.projects,
      state.activeProjectId,
      state.screens,
      state.windowFocus,
      state.settings.performance,
    ];
    if (!windowMoved && inputs.every((value, index) => value === seen[index])) return;
    seen = inputs;
    const front = paneInFront({ ...state, mainFocused: document.hasFocus() });
    const request = priorityRequest(state.settings.performance.agentPriority, front);
    const key = `${request.mode}:${request.front ?? ""}`;
    if (key === sent) return;
    sent = key;
    void invoke("priority_set", request).catch(() => {
      // Said again on the next change.
      sent = null;
    });
  };
  const onStore = () => sync(false);
  const onWindow = () => sync(true);

  onWindow();
  const unsubscribe = useKeel.subscribe(onStore);
  window.addEventListener("focus", onWindow);
  window.addEventListener("blur", onWindow);
  return () => {
    unsubscribe();
    window.removeEventListener("focus", onWindow);
    window.removeEventListener("blur", onWindow);
  };
}
