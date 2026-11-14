/**
 * What Rust needs to work out which Codex conversation is a pane's, on
 * Windows, where no Codex hook can say (see `codex_pane_session`).
 *
 * The rollout that belongs to a pane was begun in its folder after its Codex
 * started, and is not held by another pane (`taken`). Another pane running
 * Codex on the same login in the same folder (`rivals`) could have begun it
 * too; Rust binds nothing when one could have.
 */

import type { Project } from "./types.ts";

export interface CodexPeers {
  cwd: string;
  /** Other panes running the same CLI, on the same login, in the same folder. */
  rivals: string[];
  /** Conversations other panes hold. */
  taken: string[];
}

function folderKey(path: string): string {
  return path.trim().replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function codexPeers(projects: Project[], paneId: string): CodexPeers | null {
  let mine: { cwd: string; agentId: string | null; accountId: string | null } | null = null;
  for (const project of projects) {
    for (const deck of project.decks) {
      const pane = deck.panes[paneId];
      if (pane) mine = { cwd: pane.cwd ?? project.path, agentId: pane.agentId, accountId: pane.accountId };
    }
  }
  if (!mine) return null;
  const folder = folderKey(mine.cwd);
  const rivals: string[] = [];
  const taken: string[] = [];
  for (const project of projects) {
    for (const deck of project.decks) {
      for (const pane of Object.values(deck.panes)) {
        if (pane.id === paneId) continue;
        if (pane.sessionReady && pane.sessionId) taken.push(pane.sessionId);
        if (pane.agentHome?.sessionId) taken.push(pane.agentHome.sessionId);
        if (
          !pane.editor &&
          pane.resumeAgent &&
          pane.agentId === mine.agentId &&
          pane.accountId === mine.accountId &&
          folderKey(pane.cwd ?? project.path) === folder
        ) {
          rivals.push(pane.id);
        }
      }
    }
  }
  return { cwd: mine.cwd, rivals, taken };
}
