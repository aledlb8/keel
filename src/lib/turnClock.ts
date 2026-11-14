/**
 * How long an agent's turn has run, and whether it has gone quiet.
 *
 * A turn starts when a pane goes from idle, done or failed to working or
 * waiting, and lasts while it stays either of those: a question in the middle
 * is still the same turn. A working agent that has printed nothing at all for
 * `QUIET_MS` may be stuck — a hung request, a tool waiting on something that
 * will never come — and says so in text wherever its duration is shown.
 * Nothing alerts on it: a long, silent build is quiet too.
 *
 * "Printed" is any output, a spinner's redraw included, so an agent whose TUI
 * still animates is never quiet. Quiet means the terminal itself went still.
 */

import type { PaneStatus } from "./types.ts";

/** Five minutes without output while working reads as quiet. */
export const QUIET_MS = 5 * 60_000;

/**
 * How often a label that reads the clock moves on. Durations are shown to the
 * minute, so half a minute is plenty.
 */
export const CLOCK_TICK_MS = 30_000;

export interface TurnTimes {
  /** When the current turn began, wall clock. */
  turnStart?: number | undefined;
  /** When a working pane last printed, once that is `QUIET_MS` ago. */
  quietSince?: number | undefined;
}

function busy(status: PaneStatus): boolean {
  return status === "working" || status === "waiting";
}

/** "4m", "1h 5m", "2d 3h"; empty under a minute. */
export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** When the pane's current turn began, or undefined when it has none. */
export function nextTurnStart(
  previous: PaneStatus,
  current: PaneStatus,
  start: number | undefined,
  now: number,
): number | undefined {
  if (!busy(current)) return undefined;
  return busy(previous) && start !== undefined ? start : now;
}

/**
 * When a working pane went quiet — its last output, or the start of its turn
 * if it has printed nothing since — once that is `QUIET_MS` ago. Null
 * otherwise, including for a pane waiting on you: that silence is yours.
 */
export function quietSince(
  status: PaneStatus,
  turnStart: number | undefined,
  lastOutput: number | undefined,
  now: number,
): number | null {
  if (status !== "working" || turnStart === undefined) return null;
  const since = Math.max(turnStart, lastOutput ?? -Infinity);
  return now - since >= QUIET_MS ? since : null;
}

/** "Working 4m", "Quiet 12m", or plain "Working" in a turn's first minute. Null unless working. */
export function turnLabel(status: PaneStatus, times: TurnTimes, now: number): string | null {
  if (status !== "working") return null;
  if (times.quietSince !== undefined) return `Quiet ${formatElapsed(now - times.quietSince)}`;
  const elapsed = times.turnStart === undefined ? "" : formatElapsed(now - times.turnStart);
  return elapsed ? `Working ${elapsed}` : "Working";
}

/** The fuller tooltip form: "Working 14m · quiet 12m". Null unless working. */
export function turnTitle(status: PaneStatus, times: TurnTimes, now: number): string | null {
  if (status !== "working") return null;
  const elapsed = times.turnStart === undefined ? "" : formatElapsed(now - times.turnStart);
  const working = elapsed ? `Working ${elapsed}` : "Working";
  return times.quietSince === undefined
    ? working
    : `${working} · quiet ${formatElapsed(now - times.quietSince)}`;
}
