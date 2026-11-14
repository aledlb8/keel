/**
 * What Rust needs to work out which Codex conversation is a pane's, on
 * Windows, where no Codex hook can say (see `codex_pane_session`).
 *
 * A conversation is a pane's only when its first line was written in the
 * pane's folder right after an Enter in that pane, and no other pane holds it
 * (`taken`: open panes, and those on the recently-closed list, which reopen
 * on theirs). Another pane running Codex on the same login in the same folder
 * (`rivals`) could have begun it too if Enter was pressed there at the same
 * moment, so each comes with when it last was; Rust binds nothing then. The
 * pane's own linked conversation (`linked`) tells Rust whether the Enter went
 * on there.
 */

import type { ClosedEntry } from "./closedPanes.ts";
import type { Project } from "./types.ts";

export interface CodexPeers {
  cwd: string;
  /** Other panes running the same CLI, on the same login, in the same folder. */
  rivals: string[];
  /** Conversations other panes hold, open or recently closed. */
  taken: string[];
  /** The conversation this pane has linked, if any. */
  linked: string | null;
}

/** A rival as Rust takes it: the pane, and when Enter was last pressed in it. */
export interface RivalPane {
  paneId: string;
  submits: number[];
}

/** What a capture concluded: the pane's conversation, or that its link is no longer true. */
export type CodexCapture = { kind: "bind"; id: string } | { kind: "unlink" };

function folderKey(path: string): string {
  return path.trim().replace(/^\\\\\?\\/, "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function codexPeers(
  projects: Project[],
  paneId: string,
  closed: readonly ClosedEntry[] = [],
): CodexPeers | null {
  let mine: {
    cwd: string;
    agentId: string | null;
    accountId: string | null;
    linked: string | null;
  } | null = null;
  for (const project of projects) {
    for (const deck of project.decks) {
      const pane = deck.panes[paneId];
      if (pane) {
        mine = {
          cwd: pane.cwd ?? project.path,
          agentId: pane.agentId,
          accountId: pane.accountId,
          linked: pane.sessionReady && pane.sessionId ? pane.sessionId : null,
        };
      }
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
  // Reopening one of these resumes its conversation: it is spoken for.
  for (const entry of closed) {
    const panes = entry.kind === "pane" ? [entry.pane] : Object.values(entry.panes);
    for (const pane of panes) {
      if (pane.sessionId) taken.push(pane.sessionId);
    }
  }
  return { cwd: mine.cwd, rivals, taken, linked: mine.linked };
}

/** How far back a pane's Enters are kept: well past anything a capture asks about. */
export const SUBMITS_KEPT_MS = 60_000;

/** When Enter was pressed in each pane lately, on the wall clock. */
export class SubmitLog {
  private readonly times = new Map<string, number[]>();

  note(paneId: string, at: number): void {
    const kept = (this.times.get(paneId) ?? []).filter((time) => at - time <= SUBMITS_KEPT_MS);
    kept.push(at);
    this.times.set(paneId, kept);
  }

  /** The Enters in `paneId` at or after `since`. */
  since(paneId: string, since: number): number[] {
    return (this.times.get(paneId) ?? []).filter((time) => time >= since);
  }
}
