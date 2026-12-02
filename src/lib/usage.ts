/**
 * Live subscription meters for the agent CLIs Keel knows how to ask.
 *
 * The backend reads quota endpoints using each CLI's auth file, or asks the
 * official CLI itself (AGY). Agents without a quota source are omitted.
 * Named profiles are extra queries against that agent's isolated config dir.
 */

import { awakeProjects } from "./parking.ts";
import type { Agent, AgentAccount, Project, VpnPhase } from "./types";

export interface UsageWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: number | null;
  label: string;
}

export interface AgentUsage {
  agentId: string;
  accountId: string | null;
  short: string;
  name: string;
  accent: string;
  plan: string | null;
  windows: UsageWindow[];
  status: "ok" | "error";
  error: string | null;
  updatedAt: number;
  /**
   * The numbers came from a file the CLI saved, not from asking the service
   * now; `updatedAt` is when that file was written.
   */
  saved?: boolean;
}

export interface UsageSnapshot {
  agents: AgentUsage[];
  fetchedAt: number;
}

export interface UsageAgentQuery {
  id: string;
  short: string;
  name: string;
  accent: string;
  accountId?: string | null;
  /**
   * This login's CLI is running in Keel, so it renews its own sign-in and the
   * backend must not (see `liveLogins` and src-tauri/src/usage.rs).
   */
  running?: boolean;
}

/** An agent CLI running somewhere other than a pane — the Telegram assistant's turn. */
export interface LiveAgent {
  agentId: string | null;
  accountId: string | null;
}

/**
 * `usageKey`s of the logins whose CLI is running in Keel right now.
 *
 * A pane runs its agent while it has one and `resumeAgent` is set — that flag
 * is armed while the CLI runs and cleared when it exits — unless its shell has
 * exited. A pane that is about to start its agent counts too: it will renew
 * its own sign-in in a moment, and erring towards "running" only ever means
 * Keel waits instead of renewing. The default login is `accountId` null.
 *
 * A parked project runs nothing, though its panes keep `resumeAgent` so they
 * wake as the agents they were: only awake projects count.
 */
export function liveLogins(
  projects: Project[],
  exited: Record<string, true>,
  others: LiveAgent[] = [],
): Set<string> {
  const live = new Set<string>();
  for (const project of awakeProjects(projects)) {
    for (const deck of project.decks) {
      for (const pane of Object.values(deck.panes)) {
        if (pane.editor || !pane.agentId || !pane.resumeAgent || pane.id in exited) continue;
        live.add(usageKey(pane.agentId, pane.accountId));
      }
    }
  }
  for (const other of others) {
    if (other.agentId) live.add(usageKey(other.agentId, other.accountId));
  }
  return live;
}

export function formatReset(resetsAt: number | null, now = Date.now()): string {
  if (!resetsAt) return "";
  const ms = resetsAt - now;
  if (ms <= 0) return "now";
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest ? `${hours}h ${rest}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remainHours = hours % 24;
  return remainHours ? `${days}d ${remainHours}h` : `${days}d`;
}

export function formatPercent(used: number): string {
  if (!Number.isFinite(used)) return "0%";
  const rounded = Math.round(Math.min(100, Math.max(0, used)));
  return `${rounded}%`;
}

/** The window closest to empty — that is the one that will stop you first. */
export function tightestWindow<W extends UsageWindow>(windows: W[]): W | null {
  if (windows.length === 0) return null;
  return windows.reduce((best, window) =>
    window.usedPercent >= best.usedPercent ? window : best,
  );
}

export type UsageLevel = "ok" | "warn" | "hot";

/** Colour band for a used percentage: calm, getting close, nearly out. */
export function usageLevel(used: number): UsageLevel {
  if (used >= 90) return "hot";
  if (used >= 75) return "warn";
  return "ok";
}

const WINDOW_NAMES: Record<string, string> = {
  "5h": "5-hour",
  "1d": "Daily",
  wk: "Weekly",
  mo: "Monthly",
};

/** Spell out the backend's terse window tags; model buckets pass through. */
export function windowName(label: string): string {
  return WINDOW_NAMES[label] ?? label;
}

const WINDOW_SHORT: Record<string, string> = {
  "5h": "5h",
  "1d": "Day",
  wk: "Wk",
  mo: "Mo",
};

/** A window's name in a glance: "5h", "Wk", or the first letters of a model bucket. */
export function windowShortName(label: string): string {
  return WINDOW_SHORT[label] ?? label.slice(0, 4);
}

export const USAGE_POLL_MS = 120_000;

/**
 * Past this age a reading is shown as stale — dimmed, with how old it is —
 * instead of looking live. Several polls long, so one flaky request never
 * makes a login flicker; short enough that numbers which stopped updating
 * (expired sign-in, network gone) never pass for current ones.
 */
export const USAGE_STALE_MS = 10 * 60_000;

/** The same key the footer and the focused pane use for a login. */
export function usageKey(agentId: string, accountId: string | null | undefined): string {
  return `${agentId}:${accountId ?? ""}`;
}

/** A reading worth showing: it answered, and it has at least one real window. */
export function isReady(usage: AgentUsage): boolean {
  return (
    usage.status === "ok" &&
    usage.windows.some((window) => Number.isFinite(window.usedPercent))
  );
}

/** One login as the meter knows it: its latest numbers and its latest trouble. */
export interface LoginUsage {
  key: string;
  /** The newest reading with windows; until one arrives, the latest failure. */
  usage: AgentUsage;
  /** When `usage.windows` were true; null while there are none. */
  asOf: number | null;
  /** Why the latest poll brought no live numbers, or null when it did. */
  error: string | null;
}

const NO_READING = "Couldn't read usage.";

/**
 * Fold a poll into what is on screen, login by login.
 *
 * Numbers are only ever replaced by newer numbers: an error, or a saved
 * file's reading older than what is shown, keeps the numbers already shown
 * and adds its reason. A live reading always replaces them — it was just
 * asked for, and comparing it by the clock would keep old numbers looking
 * current for as long as the clock had been set back. Each login keeps its
 * own "as of" time — the backend's, which for a saved file is when the file
 * was written — and its own error, so one login failing never makes another
 * look stale or fresh.
 *
 * A login the backend left out has no sign-in, or nothing to meter, and goes.
 * A login that fails stays, with its reason. `fresh` is null when the whole
 * poll failed: nothing changes, and the numbers age on screen.
 */
export function foldUsage(
  kept: Map<string, LoginUsage>,
  fresh: AgentUsage[] | null,
  live: Set<string>,
): Map<string, LoginUsage> {
  const next = new Map<string, LoginUsage>();
  if (fresh === null) {
    for (const [key, entry] of kept) if (live.has(key)) next.set(key, entry);
    return next;
  }
  for (const usage of fresh) {
    const key = usageKey(usage.agentId, usage.accountId);
    if (!live.has(key)) continue;
    const before = kept.get(key);
    const ready = isReady(usage);
    const error = usage.error ?? (ready ? null : NO_READING);
    const older = usage.saved === true && before?.asOf != null && before.asOf > usage.updatedAt;
    if (ready && !older) {
      next.set(key, { key, usage, asOf: usage.updatedAt, error });
    } else if (before && before.asOf !== null) {
      next.set(key, { ...before, error });
    } else {
      next.set(key, { key, usage, asOf: null, error });
    }
  }
  return next;
}

/** Old enough that it must not pass for live numbers. */
export function isStale(login: LoginUsage, now: number, after = USAGE_STALE_MS): boolean {
  return login.asOf !== null && now - login.asOf > after;
}

export interface WindowNow extends UsageWindow {
  /** Its reset time has passed since the reading: it is back to zero. */
  reset: boolean;
}

/**
 * A window as it stands now. One whose reset has passed is empty again —
 * whatever the reading said before — and when the next reset falls is not
 * known until a new reading arrives.
 */
export function windowNow(window: UsageWindow, now: number): WindowNow {
  if (window.resetsAt !== null && window.resetsAt <= now) {
    return { ...window, usedPercent: 0, resetsAt: null, reset: true };
  }
  return { ...window, reset: false };
}

export function windowsNow(windows: UsageWindow[], now: number): WindowNow[] {
  return windows.map((window) => windowNow(window, now));
}

/** How much of a window has already passed, 0…1, or null when it can't be known. */
export function windowElapsed(window: UsageWindow, now: number): number | null {
  if (!window.resetsAt || !(window.windowMinutes > 0)) return null;
  const span = window.windowMinutes * 60_000;
  const left = window.resetsAt - now;
  if (left <= 0) return 1;
  if (left >= span) return 0;
  return 1 - left / span;
}

/**
 * Burning through the window noticeably faster than time is passing — at this
 * rate it runs out before it resets. Ignored early on, when a few requests can
 * look like a lot.
 */
export function aheadOfPace(window: UsageWindow, now: number): boolean {
  const elapsed = windowElapsed(window, now);
  if (elapsed === null) return false;
  const used = Math.min(100, Math.max(0, window.usedPercent)) / 100;
  return used >= 0.25 && used - elapsed >= 0.15;
}

export const USAGE_AGENT_IDS = [
  "claude",
  "codex",
  "agy",
  "grok",
  "opencode",
] as const;

const DEFAULT_PROFILE = "Default";

export function profileLabel(
  accountId: string | null | undefined,
  accounts: AgentAccount[],
): string {
  if (!accountId) return DEFAULT_PROFILE;
  return accounts.find((account) => account.id === accountId)?.name ?? "Profile";
}

/**
 * One request per login slot: the agent's default home, then every named
 * profile that can isolate its config. Profiles for agents without a quota
 * API, or without an isolation variable, are skipped.
 */
export function buildUsageQueries(
  agents: Agent[],
  accounts: AgentAccount[],
): UsageAgentQuery[] {
  const queries: UsageAgentQuery[] = [];
  for (const agent of agents) {
    if (agent.hidden) continue;
    if (
      !USAGE_AGENT_IDS.includes(agent.id as (typeof USAGE_AGENT_IDS)[number])
    ) {
      continue;
    }
    const short = agent.short || agent.id.slice(0, 2).toUpperCase();
    const base = {
      id: agent.id,
      short,
      name: agent.name,
      accent: agent.accent,
    };
    queries.push({ ...base, accountId: null });
    if (agent.id === "agy" || !agent.accountEnv?.trim()) continue;
    for (const account of accounts) {
      if (account.agentId !== agent.id) continue;
      queries.push({ ...base, accountId: account.id });
    }
  }
  return queries;
}

export function usageQueryKey(query: UsageAgentQuery[]): string {
  return query
    .map((item) => `${item.id}:${item.accountId ?? ""}`)
    .sort()
    .join("|");
}

/**
 * Whether a VPN phase change moved the route usage requests take. A poll that
 * ran while the tunnel was still coming up could only reach the logins that
 * answer directly; once the phase settles somewhere else — connected, idle, or
 * error — the whole set deserves asking again, at once. "connecting" is a
 * route still in flux, so a poll there would only repeat a half answer.
 */
export function usageRouteChanged(previous: VpnPhase, next: VpnPhase): boolean {
  return previous !== next && next !== "connecting";
}
