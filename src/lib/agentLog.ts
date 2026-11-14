/**
 * What agents did while you were looking elsewhere.
 *
 * A short record, in memory only, of the state changes worth knowing about
 * when you come back: an agent finished, stopped on an error, asked for your
 * input, or its process exited. Each entry keeps the names it had at the time
 * (a pane can be renamed or closed later), when it happened, how long the turn
 * had run, and whether you have been to that pane since.
 *
 * Three things read it:
 *
 *  - **The island, on your return.** After an away as long as the one that
 *    fades the window (`AWAY_DELAY_MS`), it says what happened meanwhile —
 *    "While you were away: 2 need you, 1 failed, 5 finished" (`awaySummary`).
 *  - **The board's history**, newest first, split at the moment you last left
 *    (`logGroups`).
 *  - **Seen marks**: visiting a pane marks its entries seen (`markSeen`).
 *
 * Kept free of React and of the store so the rules can be tested on their own.
 */

import { REWAIT_MS } from "./agentNotify.ts";
import { awakeProjects } from "./parking.ts";
import { isParked } from "./parking.ts";
import type { Deck, Pane, PaneStatus, Project } from "./types.ts";

export type LogKind = "asked" | "failed" | "finished" | "exited";

export interface AgentLogEntry {
  /** Unique within a session. */
  id: string;
  paneId: string;
  projectId: string;
  projectName: string;
  deckName: string;
  /** How many decks its project had, so the deck is named only when there is a choice. */
  deckCount: number;
  agentId: string | null;
  /** The pane's name when it happened. */
  title: string;
  kind: LogKind;
  /** Wall clock. */
  at: number;
  /** How long the turn had run by then; null when no turn was running. */
  turnMs: number | null;
  /**
   * The agent's last message when it happened, from the activity trail. Null
   * for a pane Keel keeps no trail for: nothing here reads the screen for it.
   * The trail is read about once a second and a turn's end is seen within a
   * third of one, so this is brought up to date for a few seconds after
   * (`refreshSaid`).
   */
  said: string | null;
  /** The conversation the pane had linked then, which `said` must come from. */
  sessionId?: string;
  /** You have been to its pane since. */
  seen: boolean;
}

/** Entries kept; the oldest go first. */
export const LOG_LIMIT = 300;

/** The store fields the log is derived from. */
export interface LogView {
  projects: readonly Project[];
  status: Record<string, PaneStatus>;
  exited: Record<string, true>;
  closing: Record<string, true>;
  turnStart: Record<string, number>;
  /** What each followed agent last said (`lib/trail.ts`); absent in a view with no trails. */
  trail?: Record<string, { said: string | null; sessionId?: string }>;
}

interface Placed {
  pane: Pane;
  project: Project;
  deck: Deck;
}

/**
 * Every pane, by id, of the projects that are awake. A parked project runs
 * nothing to log: parking stops it on purpose, and waking it starts nothing
 * that ended.
 */
function placed(projects: readonly Project[]): Map<string, Placed> {
  const map = new Map<string, Placed>();
  for (const project of awakeProjects(projects)) {
    for (const deck of project.decks) {
      for (const pane of Object.values(deck.panes)) map.set(pane.id, { pane, project, deck });
    }
  }
  return map;
}

const KIND_OF: Partial<Record<PaneStatus, LogKind>> = {
  done: "finished",
  failed: "failed",
  waiting: "asked",
};

let sequence = 0;

/**
 * A wait read off the screen can flicker while a prompt repaints. One that
 * comes back within `REWAIT_MS` of the last, with nothing else logged for the
 * pane in between, is the same wait — the same window the chime uses.
 */
function sameWaitAgain(log: readonly AgentLogEntry[], paneId: string, now: number): boolean {
  for (let index = log.length - 1; index >= 0; index--) {
    const entry = log[index]!;
    if (entry.paneId !== paneId) continue;
    return entry.kind === "asked" && now - entry.at < REWAIT_MS;
  }
  return false;
}

/**
 * The entries between two readings of the store: a pane that became done,
 * failed or waiting, and an agent whose process is gone — its shell exited,
 * or the CLI quit back to the prompt. A pane closed on purpose is not news,
 * and neither is a question asked by the agent you are looking at (`watching`)
 * — just as its finishing never becomes `done`. `log` is what is already
 * recorded, to fold a flickering wait into one.
 */
export function logChanges(
  before: LogView,
  after: LogView,
  log: readonly AgentLogEntry[],
  now: number,
  watching: string | null = null,
): AgentLogEntry[] {
  const was = placed(before.projects);
  const entries: AgentLogEntry[] = [];
  const add = (where: Placed, kind: LogKind, agentId: string | null, title: string) => {
    const start = after.turnStart[where.pane.id] ?? before.turnStart[where.pane.id];
    const trail = after.trail?.[where.pane.id] ?? before.trail?.[where.pane.id];
    const pane = where.pane;
    const sessionId = trail?.sessionId ??
      (pane.sessionReady && pane.sessionId ? pane.sessionId : undefined);
    entries.push({
      id: `${now.toString(36)}-${(sequence++).toString(36)}`,
      paneId: where.pane.id,
      projectId: where.project.id,
      projectName: where.project.name,
      deckName: where.deck.name,
      deckCount: where.project.decks.length,
      agentId,
      title,
      kind,
      at: now,
      turnMs: start === undefined ? null : Math.max(0, now - start),
      said: after.trail?.[where.pane.id]?.said ?? before.trail?.[where.pane.id]?.said ?? null,
      ...(sessionId ? { sessionId } : {}),
      seen: false,
    });
  };

  for (const [paneId, where] of placed(after.projects)) {
    if (where.pane.editor) continue;
    const previous = before.status[paneId] ?? "idle";
    const current = after.status[paneId] ?? "idle";
    const kind = current !== previous ? KIND_OF[current] : undefined;
    const asked = kind === "asked";
    if (
      kind &&
      !(asked && paneId === watching) &&
      !(asked && sameWaitAgain([...log, ...entries], paneId, now))
    ) {
      add(where, kind, where.pane.agentId, where.pane.title);
    }

    const old = was.get(paneId)?.pane;
    const wasLive = Boolean(old?.agentId && old.resumeAgent && !(paneId in before.exited));
    const isLive = Boolean(where.pane.agentId && where.pane.resumeAgent && !(paneId in after.exited));
    if (old && wasLive && !isLive && !(paneId in after.closing)) {
      // Named as it was: an agent typed into a shell hands the pane back to
      // the shell's own name and identity as it exits.
      add(where, "exited", old.agentId, old.title);
    }
  }
  return entries;
}

/** `entries` after `log`, keeping the newest `limit`. */
export function appendLog(
  log: readonly AgentLogEntry[],
  entries: readonly AgentLogEntry[],
  limit = LOG_LIMIT,
): AgentLogEntry[] {
  const next = [...log, ...entries];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/** Every entry for `paneId` marked seen. The same array when there was nothing to mark. */
export function markSeen(log: AgentLogEntry[], paneId: string): AgentLogEntry[] {
  if (!log.some((entry) => entry.paneId === paneId && !entry.seen)) return log;
  return log.map((entry) =>
    entry.paneId === paneId && !entry.seen ? { ...entry, seen: true } : entry,
  );
}

/** Entries no visit has seen yet. */
export function unseenCount(log: readonly AgentLogEntry[]): number {
  return log.reduce((count, entry) => count + (entry.seen ? 0 : 1), 0);
}

/** Where an entry's pane is now: still open, asleep with its parked project, or closed. */
export type EntryPlace = "open" | "parked" | "closed";

/** Every pane there is, and whether its project is parked. */
export function panePlaces(projects: readonly Project[]): Map<string, Exclude<EntryPlace, "closed">> {
  const places = new Map<string, Exclude<EntryPlace, "closed">>();
  for (const project of projects) {
    for (const deck of project.decks) {
      for (const paneId of Object.keys(deck.panes)) {
        places.set(paneId, isParked(project) ? "parked" : "open");
      }
    }
  }
  return places;
}

export function entryPlace(
  places: ReadonlyMap<string, Exclude<EntryPlace, "closed">>,
  paneId: string,
): EntryPlace {
  return places.get(paneId) ?? "closed";
}

/**
 * Entries for panes there is no going to any more — closed, or parked with
 * their project — marked seen. A visit is what marks an entry seen, and these
 * can have none, so without this the History count could never reach zero.
 * The same array when there was nothing to mark.
 */
export function markUnreachableSeen(
  log: AgentLogEntry[],
  projects: readonly Project[],
): AgentLogEntry[] {
  const places = panePlaces(projects);
  const away = (entry: AgentLogEntry) => !entry.seen && entryPlace(places, entry.paneId) !== "open";
  if (!log.some(away)) return log;
  return log.map((entry) => (away(entry) ? { ...entry, seen: true } : entry));
}

/**
 * How long after an entry the trail can still say what the agent said then.
 * The trail is read about once a second, and Keel sees a turn end within a
 * third of one, so an entry written at the end often caught the line before
 * the last ("Let me run the tests" for "All 42 pass").
 */
export const SAID_SETTLE_MS = 5_000;

/**
 * `log` with the entries `paneId` logged in the last `SAID_SETTLE_MS` saying
 * what its trail says now — only for the conversation each was logged in, and
 * only while no new turn is running, whose words would be about something
 * else. The same array when nothing changed.
 */
export function refreshSaid(
  log: AgentLogEntry[],
  paneId: string,
  trail: { sessionId: string; said: string | null },
  now: number,
  status: PaneStatus,
): AgentLogEntry[] {
  const said = trail.said;
  if (!said || status === "working") return log;
  const stale = (entry: AgentLogEntry) =>
    entry.paneId === paneId &&
    entry.kind !== "exited" &&
    entry.sessionId === trail.sessionId &&
    now >= entry.at &&
    now - entry.at <= SAID_SETTLE_MS &&
    entry.said !== said;
  if (!log.some(stale)) return log;
  return log.map((entry) => (stale(entry) ? { ...entry, said } : entry));
}

// ---- While you were away ----------------------------------------------------

/** What happened during one away, counted by agent. */
export interface AwaySummary {
  /** When you left and when you came back. */
  from: number;
  to: number;
  waiting: number;
  failed: number;
  finished: number;
  exited: number;
}

/**
 * What happened between `from` and `to`, one outcome per agent: the last
 * thing each one did. An agent that asked and then finished counts as
 * finished. One that asked counts as needing you only while it still waits —
 * a question answered from the phone meanwhile needs nothing. Null when
 * nothing worth saying happened.
 */
export function awaySummary(
  log: readonly AgentLogEntry[],
  from: number,
  to: number,
  stillWaiting: (paneId: string) => boolean,
): AwaySummary | null {
  const last = new Map<string, AgentLogEntry>();
  for (const entry of log) {
    if (entry.at >= from && entry.at <= to) last.set(entry.paneId, entry);
  }
  const summary: AwaySummary = { from, to, waiting: 0, failed: 0, finished: 0, exited: 0 };
  for (const entry of last.values()) {
    if (entry.kind === "asked") {
      if (stillWaiting(entry.paneId)) summary.waiting++;
    } else {
      summary[entry.kind]++;
    }
  }
  return summary.waiting + summary.failed + summary.finished + summary.exited > 0 ? summary : null;
}

export type AwayPart = "waiting" | "failed" | "finished" | "exited";

/** The counts worth saying, most urgent first: "2 need you", "1 failed", "5 finished". */
export function summaryParts(summary: AwaySummary): { kind: AwayPart; text: string }[] {
  const parts: { kind: AwayPart; text: string }[] = [];
  if (summary.waiting) {
    parts.push({ kind: "waiting", text: `${summary.waiting} ${summary.waiting === 1 ? "needs" : "need"} you` });
  }
  if (summary.failed) parts.push({ kind: "failed", text: `${summary.failed} failed` });
  if (summary.finished) parts.push({ kind: "finished", text: `${summary.finished} finished` });
  if (summary.exited) parts.push({ kind: "exited", text: `${summary.exited} exited` });
  return parts;
}

/** "While you were away: 2 need you, 1 failed, 5 finished" */
export function summaryText(summary: AwaySummary): string {
  return `While you were away: ${summaryParts(summary).map((part) => part.text).join(", ")}`;
}

// ---- The board's history ----------------------------------------------------

export interface LogGroup {
  title: "Since you were last here" | "Earlier" | "Since Keel started";
  entries: AgentLogEntry[];
}

/**
 * The log newest first, split at `mark` — when you last went away from Keel.
 * Before the first away of a session there is nothing to split at.
 */
export function logGroups(log: readonly AgentLogEntry[], mark: number | null): LogGroup[] {
  const newest = [...log].reverse();
  if (mark === null) {
    return newest.length ? [{ title: "Since Keel started", entries: newest }] : [];
  }
  const groups: LogGroup[] = [
    { title: "Since you were last here", entries: newest.filter((entry) => entry.at >= mark) },
    { title: "Earlier", entries: newest.filter((entry) => entry.at < mark) },
  ];
  return groups.filter((group) => group.entries.length > 0);
}

/** "Finished", "Asked for input" — what the entry says happened. */
export function logKindWords(kind: LogKind): string {
  switch (kind) {
    case "asked":
      return "Asked for input";
    case "failed":
      return "Stopped on an error";
    case "finished":
      return "Finished";
    default:
      return "Exited";
  }
}

// ---- Being away ---------------------------------------------------------------

/**
 * Whether you are at Keel, across all its windows. You are away once no Keel
 * window has had the keyboard for `awayAfter` — the same span that fades a
 * window (`AWAY_DELAY_MS`). Moving between Keel's own windows passes through a
 * moment with none focused; that is far too short to count.
 */
export class AwayWatch {
  private readonly focused = new Set<string>();
  private leftAt: number | null = null;
  private readonly awayAfter: number;

  constructor(awayAfter: number) {
    this.awayAfter = awayAfter;
  }

  /** Begin with these windows focused; with none, you are already gone. */
  start(focused: readonly string[], now: number): void {
    this.focused.clear();
    for (const label of focused) this.focused.add(label);
    this.leftAt = this.focused.size === 0 ? now : null;
  }

  /**
   * A Keel window gained or lost the keyboard (or closed: lost). Returns the
   * away that just ended, if this was coming back from one long enough.
   */
  focus(label: string, focused: boolean, now: number): { from: number; to: number } | null {
    const wasHere = this.focused.size > 0;
    if (focused) this.focused.add(label);
    else this.focused.delete(label);
    const here = this.focused.size > 0;
    if (wasHere && !here) {
      this.leftAt = now;
      return null;
    }
    if (!wasHere && here) {
      const left = this.leftAt;
      this.leftAt = null;
      return left !== null && now - left >= this.awayAfter ? { from: left, to: now } : null;
    }
    return null;
  }

  /** Some Keel window has the keyboard. */
  get here(): boolean {
    return this.focused.size > 0;
  }
}
