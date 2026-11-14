/**
 * The store's share of the agent log: the log itself and which list the agent
 * board shows. Kept in the store so the board's window gets them through the
 * mirror like the rest of its data; the main window writes them (see
 * `startAgentLog`). None of it is saved.
 */

import type { AgentLogEntry } from "../lib/agentLog.ts";

export type BoardView = "agents" | "history";

export interface AgentLogSlice {
  /** What agents did lately, oldest first (see `lib/agentLog.ts`). */
  agentLog: AgentLogEntry[];
  /**
   * When you last went away from Keel: the board's history splits there into
   * "since you were last here" and "earlier". Null before the first away.
   */
  agentLogMark: number | null;
  /** Which list the agent board shows. */
  boardView: BoardView;
  setBoardView: (view: BoardView) => void;
}

export function agentLogSlice(set: (partial: Partial<AgentLogSlice>) => void): AgentLogSlice {
  return {
    agentLog: [],
    agentLogMark: null,
    boardView: "agents",
    setBoardView(view) {
      set({ boardView: view });
    },
  };
}
