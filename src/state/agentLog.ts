/**
 * The agent log, kept by the main window. What it records and why is in
 * `lib/agentLog.ts`; this wires it to the app.
 *
 *  - **It follows the store.** Every change of a pane's status or process
 *    between two readings becomes entries, written to `agentLog`, which the
 *    board's window gets through the mirror.
 *  - **It follows you.** Whichever pane you are at while Keel has the
 *    keyboard has its entries marked seen.
 *  - **It follows Keel's windows.** Coming back after an away as long as the
 *    one that fades the window (`AWAY_DELAY_MS`) puts a summary on the island,
 *    if anything happened meanwhile.
 *
 * Nothing here starts a process or reads a screen: it only watches state the
 * attention tracker already keeps.
 */

import { create } from "zustand";

import {
  AwayWatch,
  appendLog,
  awaySummary,
  logChanges,
  markSeen,
  markUnreachableSeen,
  refreshSaid,
  type AgentLogEntry,
  type AwaySummary,
} from "../lib/agentLog.ts";
import type { PaneTrail } from "../lib/trail.ts";
import { BOARD_WINDOW, MAIN_WINDOW } from "../lib/screens.ts";
import { AWAY_DELAY_MS } from "../lib/windowFocus.ts";
import { onBoardClosed, onScreenClosed, onWindowFocus } from "../lib/windows.ts";
import { whereYouAre } from "./navigation.ts";
import { keelFocused, useKeel, type KeelState } from "./store.ts";

/** The island's "while you were away", in the main window only. */
export const useAwayNote = create<{ summary: AwaySummary | null }>(() => ({ summary: null }));

export function dismissAwayNote(): void {
  if (useAwayNote.getState().summary) useAwayNote.setState({ summary: null });
}

/** Open the agent board on its history, and let the note go. */
export function openAgentHistory(): void {
  dismissAwayNote();
  const keel = useKeel.getState();
  keel.setBoardView("history");
  keel.openBoard();
}

/** Fields that can change which pane you are at, or what the log holds. */
function visitMoved(state: KeelState, previous: KeelState): boolean {
  return (
    state.agentLog !== previous.agentLog ||
    state.activeProjectId !== previous.activeProjectId ||
    state.projects !== previous.projects ||
    state.screens !== previous.screens ||
    state.windowFocus !== previous.windowFocus
  );
}

/** Keep the log. Main window only. Returns the teardown. */
export function startAgentLog(): () => void {
  let pending: AgentLogEntry[] = [];
  /** Trails that changed since the last write, by pane: they may finish an entry's `said`. */
  let trails = new Map<string, PaneTrail>();
  let queued = false;

  /** The pane you are at, while some Keel window has the keyboard. */
  const lookingAt = (state: KeelState) => (keelFocused(state) ? whereYouAre(state).paneId : null);

  const noteVisit = () => {
    const state = useKeel.getState();
    const paneId = lookingAt(state);
    if (!paneId) return;
    const log = markSeen(state.agentLog, paneId);
    if (log !== state.agentLog) useKeel.setState({ agentLog: log });
  };

  const flush = () => {
    queued = false;
    if (pending.length > 0) {
      const entries = pending;
      pending = [];
      useKeel.setState((state) => ({ agentLog: appendLog(state.agentLog, entries) }));
    }
    if (trails.size > 0) {
      const changed = trails;
      trails = new Map();
      const state = useKeel.getState();
      const now = Date.now();
      let log = state.agentLog;
      for (const [paneId, trail] of changed) {
        log = refreshSaid(log, paneId, trail, now, state.status[paneId] ?? "idle");
      }
      if (log !== state.agentLog) useKeel.setState({ agentLog: log });
    }
    // A pane closed or parked can never be visited: nothing of it stays unseen.
    const state = useKeel.getState();
    const reachable = markUnreachableSeen(state.agentLog, state.projects);
    if (reachable !== state.agentLog) useKeel.setState({ agentLog: reachable });
    // After the write: an agent that asks while you are at it was seen asking.
    noteVisit();
  };
  // Written a moment later rather than from inside another write's notice.
  const schedule = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(flush);
  };

  const unsubscribe = useKeel.subscribe((state, previous) => {
    if (
      state.status !== previous.status ||
      state.exited !== previous.exited ||
      state.projects !== previous.projects
    ) {
      // A reopen replays old screens, and a host that stops answering stops
      // every pane at once: neither is something an agent did.
      if (state.restoreStatus !== "restoring" && !state.hostLost && !previous.hostLost) {
        const entries = logChanges(
          previous,
          state,
          [...state.agentLog, ...pending],
          Date.now(),
          lookingAt(state),
        );
        if (entries.length > 0) {
          pending.push(...entries);
          schedule();
        }
      }
    }
    if (state.trail !== previous.trail) {
      for (const [paneId, trail] of Object.entries(state.trail)) {
        if (trail !== previous.trail[paneId]) trails.set(paneId, trail);
      }
      if (trails.size > 0) schedule();
    }
    if (visitMoved(state, previous)) schedule();
  });

  const watch = new AwayWatch(AWAY_DELAY_MS);
  watch.start(document.hasFocus() ? [MAIN_WINDOW] : [], Date.now());

  const returned = (from: number, to: number) => {
    // Anything still on its way happened while you were gone.
    flush();
    const state = useKeel.getState();
    const showing = useAwayNote.getState().summary;
    // Back again before the last note went: one note covers both aways.
    const since = showing ? Math.min(showing.from, from) : from;
    useKeel.setState({ agentLogMark: since });
    useAwayNote.setState({
      summary: awaySummary(state.agentLog, since, to, (paneId) => state.status[paneId] === "waiting"),
    });
  };

  const feed = (label: string, focused: boolean) => {
    const back = watch.focus(label, focused, Date.now());
    if (back) returned(back.from, back.to);
    schedule();
  };

  // This window from the page itself; every window, this one included, from Rust.
  const onFocus = () => feed(MAIN_WINDOW, document.hasFocus());
  window.addEventListener("focus", onFocus);
  window.addEventListener("blur", onFocus);
  const stops = [
    onWindowFocus((label, focused) => feed(label, focused)),
    // A window that closed while it had the keyboard never says it lost it.
    onBoardClosed(() => feed(BOARD_WINDOW, false)),
    onScreenClosed((label) => feed(label, false)),
  ];

  return () => {
    unsubscribe();
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("blur", onFocus);
    for (const stop of stops) void stop.then((unlisten) => unlisten());
  };
}
