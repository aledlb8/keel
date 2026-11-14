/**
 * OS toasts and the chime for an agent that finished, asked for your input,
 * stopped on an error, or whose process died, while you were looking at
 * something else.
 *
 * Sounds follow focus on the specific terminal, so another deck, project,
 * editor or dialog does not silence them. OS toasts remain background-only.
 * The policy lives in `shouldAlert`, `WaitAlerts` and `SoundGate` so it can be
 * tested without IPC.
 *
 * The preferences add three things on top (`setAlertPreferences`): quiet mode
 * silences every sound and toast here — the status marks, the island and F8
 * are not alerts and keep working — each tone can be switched off, and the
 * volume scales them all. A pane's own mute is unchanged: no toast, sounds
 * still play.
 */

import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

import { playChime, type ChimeTone } from "./chime.ts";
import { sanitizeTitle, TITLE_MAX } from "./paneTitle.ts";
import {
  DEFAULT_SETTINGS,
  quietActive,
  soundOn,
  volumeGain,
  type AlertSettings,
} from "./settings.ts";

export type AgentAlertKind = "done" | "exited" | "waiting" | "failed";

const ALERT_KINDS: AgentAlertKind[] = ["done", "exited", "waiting", "failed"];

export interface AgentAlert {
  kind: AgentAlertKind;
  paneId: string;
  title: string;
  projectName: string;
  muted: boolean;
  windowFocused: boolean;
  paneFocused: boolean;
  restoring: boolean;
  /** editor pane or no agent */
  silentPane: boolean;
}

const DEBOUNCE_MS = 2000;
const MAX_RECENT_ALERTS = 200;
const recent = new Map<string, number>();
/** `null` until the first toast actually asks. Denied stays denied this session. */
let granted: boolean | null = null;

function alertKey(paneId: string, kind: AgentAlertKind): string {
  return `${paneId}:${kind}`;
}

/** Drop debounce memory for a pane that was closed. */
export function forgetPaneAlerts(paneId: string): void {
  for (const kind of ALERT_KINDS) recent.delete(alertKey(paneId, kind));
}

/** Drop stale debounce entries, then the oldest if the map is still over the cap. */
export function pruneAlertMap(
  map: Map<string, number>,
  now: number,
  max = MAX_RECENT_ALERTS,
): void {
  for (const [key, at] of map) {
    if (now - at >= DEBOUNCE_MS) map.delete(key);
  }
  if (map.size <= max) return;
  const extra = map.size - max;
  const oldest = [...map].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  for (const [key] of oldest.slice(0, extra)) map.delete(key);
}

let preferences: AlertSettings = DEFAULT_SETTINGS.alerts;

/** The alert preferences every later alert follows. */
export function setAlertPreferences(alerts: AlertSettings): void {
  preferences = alerts;
}

export function shouldAlert(
  alert: AgentAlert,
  alerts: AlertSettings = preferences,
  now: number = Date.now(),
): { notify: boolean; chime: boolean } {
  const ok = !alert.silentPane && !alert.restoring && !quietActive(alerts, now);
  return {
    notify: ok && !alert.muted && !alert.windowFocused,
    chime: ok && !alert.paneFocused && soundOn(alerts, TONE[alert.kind]),
  };
}

export function alertCopy(
  alert: Pick<AgentAlert, "kind" | "title" | "projectName">,
): { title: string; body: string } {
  const title = sanitizeTitle(alert.title).slice(0, TITLE_MAX) || "Agent";
  if (alert.kind === "exited") {
    return { title: `${title} exited`, body: "The agent process stopped" };
  }
  const project = sanitizeTitle(alert.projectName).slice(0, TITLE_MAX);
  if (alert.kind === "failed") {
    return { title: `${title} stopped on an error`, body: project ? `In ${project}` : "" };
  }
  return {
    title: alert.kind === "waiting" ? `${title} needs input` : `${title} finished`,
    body: project ? `Waiting in ${project}` : "",
  };
}

/** A process that died sounds like a finish: something is over, look when you can. */
const TONE: Record<AgentAlertKind, ChimeTone> = {
  done: "done",
  exited: "done",
  waiting: "waiting",
  failed: "failed",
};

/** A question blocks an agent outright; a failure has stopped it; the rest can wait. */
const URGENCY: Record<AgentAlertKind, number> = { done: 0, exited: 0, failed: 1, waiting: 2 };

/** Alerts this close together make one sound. */
export const SOUND_WINDOW_MS = 3_000;

/**
 * One sound for a burst of alerts. Six agents finishing within a few seconds
 * of each other chime once, not six times. The exception is a more urgent
 * kind landing inside the window: a question right after a finish still
 * sounds, so the ear is never told "done" when something is blocked.
 */
export class SoundGate {
  private openedAt = -Infinity;
  private loudest = -1;

  allow(kind: AgentAlertKind, now: number): boolean {
    const urgency = URGENCY[kind];
    if (now < this.openedAt || now - this.openedAt >= SOUND_WINDOW_MS) {
      this.openedAt = now;
      this.loudest = urgency;
      return true;
    }
    if (urgency <= this.loudest) return false;
    this.loudest = urgency;
    return true;
  }
}

let sounds = new SoundGate();

/** Forget recent sounds, so the next alert plays. For tests. */
export function resetAlertSounds(): void {
  sounds = new SoundGate();
}

/** How long a wait must hold before it is worth a sound. */
export const WAIT_HOLD_MS = 1_500;
/**
 * A screen-read wait that comes back this soon after one we alerted for is
 * the same wait: the prompt flickered, it was not asked again.
 */
export const REWAIT_MS = 10_000;

interface Wait {
  since: number;
  alerted: boolean;
  /** When it stopped waiting, if it has. */
  endedAt: number | null;
}

/**
 * When a pane's "waiting" is worth an alert. Agents without hooks are read off
 * the screen, and a permission prompt mid-repaint can flap between waiting
 * and working. So a wait alerts only once it has held for `WAIT_HOLD_MS`, at
 * most once, and for screen-read agents a wait that resumes within
 * `REWAIT_MS` of an alerted one is that same wait. Hook-reported waits are
 * reliable: each new one is a new question.
 */
export class WaitAlerts {
  private waits = new Map<string, Wait>();

  /** Feed one reading; true when this reading should alert. */
  observe(paneId: string, waiting: boolean, now: number, screenRead: boolean): boolean {
    const wait = this.waits.get(paneId);
    if (!waiting) {
      if (!wait) return false;
      if (!wait.alerted || !screenRead) this.waits.delete(paneId);
      else if (wait.endedAt === null) wait.endedAt = now;
      else if (now - wait.endedAt > REWAIT_MS) this.waits.delete(paneId);
      return false;
    }
    if (!wait || (wait.endedAt !== null && (!wait.alerted || now - wait.endedAt > REWAIT_MS))) {
      this.waits.set(paneId, { since: now, alerted: false, endedAt: null });
      return false;
    }
    wait.endedAt = null;
    if (wait.alerted || now - wait.since < WAIT_HOLD_MS) return false;
    wait.alerted = true;
    return true;
  }

  /** Keep only panes that still exist. */
  retain(paneIds: Set<string>): void {
    for (const paneId of this.waits.keys()) {
      if (!paneIds.has(paneId)) this.waits.delete(paneId);
    }
  }
}

/** Request permission once, then send a silent OS toast. Never throws. */
export function notifyAgent(alert: AgentAlert): void {
  try {
    const { notify, chime } = shouldAlert(alert);
    if (!notify && !chime) return;
    const key = alertKey(alert.paneId, alert.kind);
    const now = Date.now();
    pruneAlertMap(recent, now);
    const last = recent.get(key);
    if (last !== undefined && now >= last && now - last < DEBOUNCE_MS) return;
    recent.set(key, now);
    pruneAlertMap(recent, now);
    if (chime && sounds.allow(alert.kind, now)) {
      playChime(TONE[alert.kind], volumeGain(preferences.volume));
    }
    if (notify) void sendSilent(alert);
  } catch {
    /* Never throw into the tracker. */
  }
}

async function sendSilent(alert: AgentAlert): Promise<void> {
  try {
    const { title, body } = alertCopy(alert);
    if (granted == null) {
      granted = await isPermissionGranted();
      if (!granted) granted = (await requestPermission()) === "granted";
    }
    if (!granted) return;
    // No `sound`: we play our own chime. Windows + an OS sound would double.
    sendNotification(body ? { title, body } : { title });
  } catch {
    /* Dev toasts can fail; a missing plugin must not interrupt the session. */
  }
}
