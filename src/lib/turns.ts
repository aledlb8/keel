/**
 * Agents' turns as change sets: what one turn of one pane did to its work
 * tree, measured between the checkpoint taken when it began and the one taken
 * when it ended (see `checkpoints.ts`), or the work tree now while it runs.
 *
 * A checkpoint is of the folder, not of the agent. When another agent worked
 * in the same repository during a turn, that turn's change set holds its
 * edits too. Nothing here pretends otherwise: overlapping turns are found so
 * the panel can say so in a line, and so a whole-turn rewind — which would
 * undo the other agent's work as well — is refused.
 */

import type { ChangeSource } from "./agentMessage.ts";
import { formatElapsed } from "./turnClock.ts";
import type { EditorRef } from "./types.ts";
import type { CommitFile } from "./workspace.ts";

export interface Turn {
  /** `paneId:startedAt`. */
  id: string;
  paneId: string;
  projectId: string;
  agentId: string | null;
  /** The pane's name, as of the turn's last edge. */
  title: string;
  /** The folder the pane was in. */
  folder: string;
  /** The top of the work tree that folder is in, once known. */
  repo: string | null;
  startedAt: number;
  /** Null while the turn runs. */
  endedAt: number | null;
  /** Checkpoint commits; null while being taken, or when there is none. */
  start: string | null;
  end: string | null;
  /** HEAD at each edge. A turn whose HEAD moved made commits. */
  startHead: string | null;
  endHead: string | null;
  pendingStart: boolean;
  pendingEnd: boolean;
  /** Why the start has no checkpoint: the turn can't be shown or taken back. */
  missing: string | null;
  /** Why the end has none: the turn is measured to now instead. */
  endMissing: string | null;
  /** The agent's own hooks said the turn ended on an error. */
  failed: boolean;
  /**
   * Other turns known to have run in the same work tree at some moment of
   * this one, by id. Recorded when the overlap is seen (`noteOverlaps`), so
   * it outlives those turns once their pane drops them past its cap.
   */
  sharedWith: string[];
}

/** Turns each pane keeps, newest first. */
export const TURNS_PER_PANE = 10;

export function turnId(paneId: string, startedAt: number): string {
  return `${paneId}:${startedAt}`;
}

/**
 * A folder as the OS compares it: Windows ignores case and takes either
 * slash; elsewhere the path is the path.
 */
export function repoKey(path: string): string {
  const slashed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:(\/|$)/.test(slashed) || slashed.startsWith("//")
    ? slashed.toLowerCase()
    : slashed;
}

export function sameRepo(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && repoKey(a) === repoKey(b);
}

/** A new turn goes first; each pane keeps only its last `perPane`. */
export function addTurn(turns: readonly Turn[], turn: Turn, perPane = TURNS_PER_PANE): Turn[] {
  const kept = new Map<string, number>();
  return [turn, ...turns.filter((item) => item.id !== turn.id)].filter((item) => {
    const seen = kept.get(item.paneId) ?? 0;
    kept.set(item.paneId, seen + 1);
    return seen < perPane;
  });
}

/** The same list when the turn is gone, so a late answer changes nothing. */
export function patchTurn(turns: Turn[], id: string, patch: Partial<Turn>): Turn[] {
  const index = turns.findIndex((item) => item.id === id);
  if (index < 0) return turns;
  const next = [...turns];
  next[index] = { ...turns[index]!, ...patch };
  return next;
}

/** The pane's turn that has not ended. */
export function runningTurn(turns: readonly Turn[], paneId: string): Turn | undefined {
  return turns.find((item) => item.paneId === paneId && item.endedAt === null);
}

/** The pane's newest turn, running or not. */
export function latestTurn(turns: readonly Turn[], paneId: string): Turn | undefined {
  let latest: Turn | undefined;
  for (const item of turns) {
    if (item.paneId === paneId && (!latest || item.startedAt > latest.startedAt)) latest = item;
  }
  return latest;
}

/** Turns in one work tree, newest first. */
export function repoTurns(turns: readonly Turn[], repo: string | null): Turn[] {
  return turns
    .filter((item) => sameRepo(item.repo, repo))
    .sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * Which panes began a turn and which ended one, between two readings of the
 * store's `turnStart`. A start that moved is one turn ending and another
 * beginning.
 */
export function turnEdges(
  previous: Readonly<Record<string, number>>,
  current: Readonly<Record<string, number>>,
): { began: string[]; ended: string[] } {
  const began = Object.keys(current).filter((paneId) => previous[paneId] !== current[paneId]);
  const ended = Object.keys(previous).filter((paneId) => previous[paneId] !== current[paneId]);
  return { began, ended };
}

/**
 * Other panes' turns in the same work tree that were running at some moment
 * of this one. Their edits are in this turn's change set too.
 */
export function overlapping(turns: readonly Turn[], turn: Turn, now: number): Turn[] {
  const end = turn.endedAt ?? now;
  return turns.filter(
    (other) =>
      other.id !== turn.id &&
      other.paneId !== turn.paneId &&
      sameRepo(other.repo, turn.repo) &&
      other.startedAt < end &&
      (other.endedAt ?? now) > turn.startedAt,
  );
}

/**
 * Write down, on `id` and on each turn it overlaps, that they overlapped.
 * `overlapping` decides it from the turns still listed, and a pane keeps only
 * its last few: a short turn that ran during a long one can be dropped while
 * the long one is still listed, and the long one would then pass for
 * unshared. Called once a turn's work tree is known — the moment an overlap
 * can first be seen. The same list when nothing new is learnt.
 */
export function noteOverlaps(turns: Turn[], id: string, now: number): Turn[] {
  const turn = turns.find((item) => item.id === id);
  if (!turn) return turns;
  const others = new Set(overlapping(turns, turn, now).map((item) => item.id));
  if (others.size === 0) return turns;
  let changed = false;
  const next = turns.map((item) => {
    const learnt =
      item.id === id
        ? [...others].filter((other) => !item.sharedWith.includes(other))
        : others.has(item.id) && !item.sharedWith.includes(id)
          ? [id]
          : [];
    if (learnt.length === 0) return item;
    changed = true;
    return { ...item, sharedWith: [...item.sharedWith, ...learnt] };
  });
  return changed ? next : turns;
}

/**
 * Who else worked in the work tree during a turn: the turns still listed,
 * and how many there were in all, counting ones since dropped.
 */
export function sharers(
  turns: readonly Turn[],
  turn: Turn,
  now: number,
): { listed: Turn[]; count: number } {
  const listed = overlapping(turns, turn, now);
  const ids = new Set([...listed.map((item) => item.id), ...turn.sharedWith]);
  return { listed, count: ids.size };
}

/** Why a turn another agent shared can't be rewound whole. */
export const SHARED_TURN =
  "Another agent worked here during this turn, so rewinding it would undo that agent's edits too. Restore files one at a time instead.";

/**
 * Why a turn whose end has no checkpoint can't be rewound whole. Its change
 * set runs to the files as they are now, so a rewind would take back every
 * edit made since it ended too — another agent's, or your own saves.
 */
export const NO_END =
  "This turn's end has no checkpoint, so its changes can't be told apart from later ones. Restore files one at a time instead.";

/** Why a whole turn can't be rewound right now, or null when it can. */
export function rewindBlock(turn: Turn, turns: readonly Turn[], now: number): string | null {
  if (!turn.start) return "This turn has no checkpoint to go back to.";
  if (runningTurn(turns, turn.paneId)) {
    return turn.endedAt === null
      ? "The agent is still working on this turn. Wait until it finishes."
      : "The agent is working again in this pane. Wait until it finishes.";
  }
  if (turn.pendingEnd) return "The end of this turn is still being recorded.";
  if (!turn.end) return NO_END;
  if (sharers(turns, turn, now).count > 0) return SHARED_TURN;
  return null;
}

/**
 * Why one file of a turn can't be put back right now, or null. Overlap is no
 * reason: picking a file is a choice made knowing whose it is.
 */
export function restoreBlock(turn: Turn, turns: readonly Turn[]): string | null {
  if (!turn.start) return "This turn has no checkpoint to go back to.";
  if (runningTurn(turns, turn.paneId)) return "The agent is still working. Wait until it finishes.";
  return null;
}

/**
 * What restoring one file of a turn says before it goes ahead. `since` is
 * whether the file changed again after the turn ended — or null when that
 * can't be told, because the turn's end has no checkpoint. Either way any
 * such change goes with it, and the dialog must say so.
 */
export function restoreMessage(name: string, created: boolean, since: boolean | null): string {
  const parts = [
    created
      ? `${name} was created by this turn, so it goes to the Recycle Bin.`
      : `${name} goes back to how it was when the turn started.`,
  ];
  if (since === true) {
    parts.push("It changed again after the turn ended; those later changes go too.");
  } else if (since === null) {
    parts.push("This turn's end has no checkpoint, so any change made to it since then goes too.");
  }
  parts.push("You can undo this from the notice that follows.");
  return parts.join(" ");
}

/** The turn's files as the diff view opens them: start to end, or to now. */
export function turnDiffRef(turn: Turn, rel: string): EditorRef | null {
  if (!turn.start) return null;
  return {
    kind: "diff",
    rel,
    staged: false,
    base: turn.start,
    ...(turn.end ? { rev: turn.end } : {}),
  };
}

/** The turn a diff from `base` to `rev` (or to now) belongs to. */
export function turnOfDiff(
  turns: readonly Turn[],
  base: string,
  rev: string | null | undefined,
): Turn | undefined {
  return turns.find((item) => item.start === base && (rev ? item.end === rev : true));
}

/** The paths to hand back for one row: a rename is its old name and its new one. */
export function restorePaths(file: Pick<CommitFile, "path" | "origPath">): string[] {
  return file.origPath ? [file.origPath, file.path] : [file.path];
}

/** The turn committed something along the way. */
export function headMoved(turn: Turn): boolean {
  return turn.startHead !== null && turn.endHead !== null && turn.startHead !== turn.endHead;
}

/** Lines added and removed across a turn's files. */
export function totals(files: readonly CommitFile[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of files) {
    added += file.stat?.added ?? 0;
    removed += file.stat?.removed ?? 0;
  }
  return { added, removed };
}

/** How long the turn ran, or has run: "4m", or "under a minute". */
export function turnLength(turn: Turn, now: number): string {
  return formatElapsed((turn.endedAt ?? now) - turn.startedAt) || "under a minute";
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/**
 * How "Send to agent" names a change from a turn's diff: whose turn and when,
 * start to end — or since its start, for a diff that runs to now.
 */
export function turnChangeSource(
  turn: Turn | undefined,
  agent: string | null,
  rev: string | null | undefined,
): ChangeSource {
  const untilNow = !rev;
  if (!turn) return { kind: "turn", agent: null, from: null, to: null, untilNow };
  return {
    kind: "turn",
    agent,
    from: clock(turn.startedAt),
    to: !untilNow && turn.endedAt !== null ? clock(turn.endedAt) : null,
    untilNow,
  };
}

/** "14:02 – 14:09", or "14:02 – now" while it runs or when its end has no checkpoint. */
export function turnSpan(turn: Turn): string {
  const end = turn.endedAt !== null && turn.end ? clock(turn.endedAt) : "now";
  return `${clock(turn.startedAt)} – ${end}`;
}

/** Files changed since the turn ended, among the ones it changed. */
export function changedSince(turnFiles: readonly CommitFile[], since: readonly CommitFile[]): number {
  const later = new Set(since.flatMap((file) => restorePaths(file)));
  return turnFiles.filter((file) => restorePaths(file).some((path) => later.has(path))).length;
}
