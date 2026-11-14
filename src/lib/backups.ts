/**
 * keel.json's rolling copies, and what to offer when it will not open.
 *
 * Rust keeps the copies (src-tauri/src/backups.rs): the file each of the last
 * three launches opened, one copy a day for a week, and whatever a restore or
 * "Start empty" replaced. This decides what the recovery panel says and which
 * ways out it offers, so the panel itself stays a picture of the decision.
 */

export type BackupKind = "launch" | "day" | "replaced";

export interface BackupInfo {
  /** File name inside the backups folder; what `state_restore` takes. */
  name: string;
  kind: BackupKind;
  /** When the layout in it was last saved. */
  savedAt: number;
  projects: number;
}

/** What `state_backups` reports. */
export interface StateRecovery {
  /** The backups folder. */
  folder: string;
  /** keel.json is on disk right now. */
  present: boolean;
  /** The file Keel moved aside because it would not load. */
  broken: string | null;
  /** Why the last load failed. */
  error: string | null;
  backups: BackupInfo[];
}

/** What became of the layout a restore or "Start empty" replaced. */
export interface Replaced {
  /** The backup it was copied to. */
  backup: string | null;
  /** Where a file that would not load was moved instead. */
  broken: string | null;
}

export interface RecoveryPlan {
  /** What went wrong, in a sentence. */
  problem: string;
  /** What became of the file. */
  detail: string;
  /**
   * Loading again could work, because keel.json is still where it was. When
   * it was moved aside or is missing, a retry has nothing to load and must
   * not be offered: it could only come back empty.
   */
  canRetry: boolean;
  /** The backup to offer first: the most recently saved. */
  latest: BackupInfo | null;
  /** The rest, newest first. */
  older: BackupInfo[];
}

export function recoveryPlan(info: StateRecovery | null): RecoveryPlan {
  const sorted = [...(info?.backups ?? [])].sort((a, b) => b.savedAt - a.savedAt);
  const latest = sorted[0] ?? null;
  const older = sorted.slice(1);
  if (!info) {
    return {
      problem: "Keel couldn't open your saved layout.",
      detail: "Nothing has been saved over it.",
      canRetry: true,
      latest,
      older,
    };
  }
  if (info.present) {
    const reason = info.error ? ` ${sentence(info.error)}` : "";
    return {
      problem: `keel.json couldn't be opened.${reason}`,
      detail: "The file hasn't been changed.",
      canRetry: true,
      latest,
      older,
    };
  }
  if (info.broken) {
    return {
      problem: "keel.json couldn't be read.",
      detail: `Keel moved it aside as ${info.broken}, so nothing is saved over it.`,
      canRetry: false,
      latest,
      older,
    };
  }
  return {
    problem: "keel.json is missing from the config folder.",
    detail: "Nothing has been saved in its place.",
    canRetry: false,
    latest,
    older,
  };
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function projectCount(count: number): string {
  if (count === 0) return "No projects";
  return count === 1 ? "1 project" : `${count} projects`;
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

/** "Today at 09:46", "Yesterday at 18:20", "Thu 12 Nov, 18:20". */
export function formatSavedAt(ms: number, now: number, options: ClockOptions = {}): string {
  const { locale, timeZone } = options;
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  }).format(ms);
  const day = calendarDay(ms, timeZone);
  if (day === calendarDay(now, timeZone)) return `Today at ${time}`;
  if (day === calendarDay(now - 86_400_000, timeZone)) return `Yesterday at ${time}`;
  const sameYear = day.slice(0, 4) === calendarDay(now, timeZone).slice(0, 4);
  const date = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone,
  }).format(ms);
  return `${date}, ${time}`;
}

/** `formatSavedAt` to follow "saved": "today at 09:46", "on Thu 12 Nov, 18:20". */
export function savedWhen(ms: number, now: number, options: ClockOptions = {}): string {
  const text = formatSavedAt(ms, now, options);
  if (text.startsWith("Today") || text.startsWith("Yesterday")) {
    return text.charAt(0).toLowerCase() + text.slice(1);
  }
  return `on ${text}`;
}

/** The faint note beside a backup that is not simply an earlier save. */
export function backupNote(kind: BackupKind): string | null {
  return kind === "replaced" ? "Replaced by a restore" : null;
}

/** The second line of a toast after a restore. */
export function replacedNote(replaced: Replaced): string | undefined {
  if (replaced.backup) return "The layout it replaced is kept as a backup.";
  if (replaced.broken) return `The file that wouldn't open is still there as ${replaced.broken}.`;
  return undefined;
}

/** What "Start empty" says it did, so nobody wonders where the old layout went. */
export function startEmptyNote(replaced: Replaced, backups: number): string {
  const kept = replaced.backup
    ? "Your previous layout is kept as a backup."
    : replaced.broken
      ? `The file that wouldn't open is kept as ${replaced.broken}.`
      : "";
  const more =
    backups > 0
      ? `Restore a backup… in the Help menu lists ${backups === 1 ? "1 earlier layout" : `${backups} earlier layouts`}.`
      : "";
  return [kept, more].filter(Boolean).join(" ");
}
