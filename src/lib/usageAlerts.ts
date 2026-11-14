/**
 * One warning per usage window, when it matters.
 *
 * A login is worth interrupting for when one of its windows reaches 90%, or
 * is running so far ahead of the clock that it will run out before it resets
 * (`aheadOfPace`). Each window of each login warns once: polls that find it
 * still past the line say nothing more, and a window already past it when
 * Keel opens warns once for this launch, not on every poll. When the window
 * resets and a new one begins, it can warn again.
 *
 * The memory is a value passed in and handed back, so this stays pure; the
 * caller keeps it for the life of the window (see `useAgentUsage`).
 */

import {
  aheadOfPace,
  formatPercent,
  windowElapsed,
  windowName,
  windowNow,
  type LoginUsage,
  type UsageWindow,
} from "./usage.ts";

export const HOT_PERCENT = 90;

export interface UsageAlert {
  /** `usageKey` of the login. */
  key: string;
  agentId: string;
  accountId: string | null;
  name: string;
  window: UsageWindow;
  /** Nearly out, or on course to run out before the reset. */
  kind: "hot" | "pace";
}

interface Seen {
  resetsAt: number | null;
  windowMinutes: number;
  warned: boolean;
}

/** What has been warned about, by login and window. */
export type AlertMemory = ReadonlyMap<string, Seen>;

/**
 * Whether a reading belongs to the window last seen under the same name.
 * Reset times wobble a little between polls; a different window's reset is a
 * whole window away. Once the remembered reset has passed, that window is over.
 */
function sameWindow(seen: Seen, window: UsageWindow, now: number): boolean {
  if (seen.resetsAt !== null && seen.resetsAt <= now) return false;
  if (seen.resetsAt === null || window.resetsAt === null) return true;
  const slack = Math.min((window.windowMinutes * 60_000) / 2, 3_600_000);
  return Math.abs(seen.resetsAt - window.resetsAt) <= slack;
}

export function usageAlerts(
  memory: AlertMemory,
  logins: Iterable<LoginUsage>,
  now: number,
): { alerts: UsageAlert[]; memory: AlertMemory } {
  const next = new Map(memory);
  const alerts: UsageAlert[] = [];
  for (const login of logins) {
    if (login.asOf === null) continue;
    for (const raw of login.usage.windows) {
      const window = windowNow(raw, now);
      // A window that has reset is empty; nothing to say until a new reading.
      if (window.reset) continue;
      const id = `${login.key}|${window.label}`;
      const seen = next.get(id);
      const current = seen && sameWindow(seen, window, now) ? seen : undefined;
      const hot = window.usedPercent >= HOT_PERCENT;
      const pace = !hot && aheadOfPace(window, now);
      const warn = (hot || pace) && !current?.warned;
      next.set(id, {
        resetsAt: window.resetsAt ?? current?.resetsAt ?? null,
        windowMinutes: window.windowMinutes,
        warned: Boolean(current?.warned) || warn,
      });
      if (!warn) continue;
      alerts.push({
        key: login.key,
        agentId: login.usage.agentId,
        accountId: login.usage.accountId,
        name: login.usage.name,
        window: raw,
        kind: hot ? "hot" : "pace",
      });
    }
  }
  return { alerts, memory: next };
}

export interface ClockOptions {
  locale?: string;
  timeZone?: string;
}

function calendarDay(ms: number, timeZone: string | undefined): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(ms);
}

/** "today at 14:30", "tomorrow at 09:00", "on Tue at 09:00", "on 21 Nov". */
export function formatResetAt(resetsAt: number, now: number, options: ClockOptions = {}): string {
  const { locale, timeZone } = options;
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(resetsAt);
  const day = calendarDay(resetsAt, timeZone);
  if (day === calendarDay(now, timeZone)) return `today at ${time}`;
  if (day === calendarDay(now + 86_400_000, timeZone)) return `tomorrow at ${time}`;
  if (resetsAt - now < 6 * 86_400_000) {
    const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone }).format(resetsAt);
    return `on ${weekday} at ${time}`;
  }
  const date = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", timeZone }).format(
    resetsAt,
  );
  return `on ${date}`;
}

/** "5-hour", "weekly", or a model's own name: "its Opus limit". */
function limitName(label: string): string {
  const name = windowName(label);
  return name === label ? label : name.toLowerCase();
}

/**
 * Which window of which login a phone notice is about. The desktop warns once
 * per launch, which is fine for a toast but spam on a phone, so Rust keeps
 * the notices it sent on disk and sends each window's once (see
 * src-tauri/src/usage_notices.rs).
 */
export interface NoticeWindow {
  /** `usageKey` of the login. */
  login: string;
  /** The window's label: "5h", "wk", a model's name. */
  window: string;
  resetsAt: number | null;
  windowMinutes: number;
}

export function noticeWindow(alert: UsageAlert): NoticeWindow {
  return {
    login: alert.key,
    window: alert.window.label,
    resetsAt: alert.window.resetsAt,
    windowMinutes: alert.window.windowMinutes,
  };
}

/**
 * The same alert as one line for the phone: "Claude Code (Work) has used 92%
 * of its 5-hour limit. Resets today at 14:30."
 */
export function alertNotice(
  alert: UsageAlert,
  login: string,
  now: number,
  options: ClockOptions = {},
): string {
  const { title, description } = alertMessage(alert, login, now, options);
  return `${title}. ${description}`;
}

/** The toast for an alert: who, which limit, and when it resets. */
export function alertMessage(
  alert: UsageAlert,
  login: string,
  now: number,
  options: ClockOptions = {},
): { title: string; description: string } {
  const who = `${alert.name} (${login})`;
  const limit = limitName(alert.window.label);
  const used = formatPercent(alert.window.usedPercent);
  const resets =
    alert.window.resetsAt !== null
      ? `Resets ${formatResetAt(alert.window.resetsAt, now, options)}.`
      : "Its reset time isn't known.";
  if (alert.kind === "hot") {
    return { title: `${who} has used ${used} of its ${limit} limit`, description: resets };
  }
  const elapsed = windowElapsed(alert.window, now) ?? 0;
  return {
    title: `${who} is on course to run out of its ${limit} limit`,
    description: `${used} used with ${Math.round(elapsed * 100)}% of the window gone. ${resets}`,
  };
}
