/**
 * IPC for the main agent (see `src-tauri/src/assistant.rs`). The bot token goes
 * in and never comes back out: the window only learns whether one is set.
 */

import { listen } from "@tauri-apps/api/event";

import { invoke } from "./invoke.ts";
import type { NoticeWindow } from "./usageAlerts.ts";

export type AssistantPhase = "off" | "connecting" | "online" | "error";
export type AssistantForward = "never" | "background" | "always";

export interface AssistantSnapshot {
  tokenSet: boolean;
  /** The bot's @username, without the @. */
  bot: string | null;
  phase: AssistantPhase;
  error: string | null;
  /** Name of the paired Telegram account. */
  owner: string | null;
  pairingCode: string | null;
  pairingLink: string | null;
  agentId: string | null;
  accountId: string | null;
  forward: AssistantForward;
  enabled: boolean;
  busy: boolean;
  /** What the agent is doing right now, as a short label. */
  activity: string | null;
  queued: number;
  hasSession: boolean;
  toolsReady: boolean;
  /** How voice messages are transcribed, or `null` when they can't be. */
  voice: string | null;
  /** Languages voice messages may be in, as Whisper codes. Empty means any. */
  languages: string[];
  /** Text the phone when a login nearly runs out of a usage limit. */
  usageNotices: boolean;
  /**
   * Replies and notices that haven't reached the phone yet. Keel keeps them
   * and sends them when Telegram answers again.
   */
  unsent: number;
  /**
   * A question the agent asked here with `ask_user`, still waiting for an
   * answer, whose options show as buttons. `null` once it's answered, closed
   * by a newer message, or asked on the phone instead.
   */
  question: AssistantQuestion | null;
}

export interface AssistantQuestion {
  id: number;
  text: string;
  options: string[];
}

export type AssistantLogKind = "in" | "out" | "tool" | "event" | "error";

export interface AssistantLogEntry {
  id: number;
  /** Milliseconds since the epoch. */
  at: number;
  kind: AssistantLogKind;
  text: string;
}

export interface AssistantToolCall {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AssistantConfigure {
  agentId?: string | null;
  accountId?: string | null;
  forward?: AssistantForward;
  enabled?: boolean;
  languages?: string[];
  usageNotices?: boolean;
}

/**
 * Whose work a pane is doing: the main agent's (`started`), the user's with a
 * request the main agent passed on (`handed`), or only the user's.
 */
export type AssistantPaneWhose = "started" | "handed" | "user";

export interface AssistantPaneEvent {
  /**
   * What happened to the pane. `handoff` and `handoffFailed` say how a
   * handoff the main agent started with notes came out: the new pane, or the
   * pane it was to start from and why it didn't.
   */
  kind: "done" | "waiting" | "exited" | "handoff" | "handoffFailed";
  paneId: string;
  title: string;
  agent: string;
  project: string;
  whose: AssistantPaneWhose;
  tail: string;
  windowFocused: boolean;
  /** The pane's folder, so a finished pane's report can say what changed in it. */
  cwd: string;
  /** For a handoff, Keel's own line saying how it went. */
  detail?: string;
}

/** Panes the main agent started, and the user's panes it passed a request to. */
export interface AssistantPaneSets {
  started: string[];
  handed: string[];
}

/** Catalogue ids that can be the main agent. Mirrors `assistant_agents::SUPPORTED`. */
export const MAIN_AGENTS = ["claude", "codex", "opencode", "pi", "grok"] as const;

export const assistantIpc = {
  snapshot: () => invoke<AssistantSnapshot>("assistant_snapshot"),
  log: () => invoke<AssistantLogEntry[]>("assistant_log"),
  setToken: (token: string) => invoke<AssistantSnapshot>("assistant_set_token", { token }),
  pair: () => invoke<AssistantSnapshot>("assistant_pair"),
  unpair: () => invoke<AssistantSnapshot>("assistant_unpair"),
  configure: (change: AssistantConfigure) =>
    invoke<AssistantSnapshot>("assistant_configure", { change }),
  newConversation: () => invoke<AssistantSnapshot>("assistant_new_conversation"),
  checkVoice: () => invoke<AssistantSnapshot>("assistant_check_voice"),
  stop: () => invoke<boolean>("assistant_stop"),
  /** A message typed in Keel. It is answered in Keel, and needs no phone. */
  send: (text: string) => invoke<void>("assistant_send", { text }),
  /** Pick option `choice` of question `question`, as a tap on the phone would. */
  answer: (question: number, choice: number) =>
    invoke<void>("assistant_answer", { question, choice }),
  /**
   * A usage warning the desktop just showed, for the phone as a plain notice.
   * Rust sends it only to a paired phone, unpaused, with the setting on, and
   * only once per window of that login — across launches and Keels.
   */
  usageNotice: (text: string, notice: NoticeWindow) =>
    invoke<void>("assistant_usage_notice", { text, notice }),
  /** Whether any Keel window has focus, whenever that changes. */
  focus: (focused: boolean) => invoke<void>("assistant_focus", { focused }),
  toolResult: (callId: string, ok: boolean, text: string) =>
    invoke<void>("assistant_tool_result", { callId, ok, text }),
  paneEvent: (event: AssistantPaneEvent) => invoke<void>("assistant_pane_event", { event }),
  /** A pane stopped waiting for input, so a queued question about it is moot. */
  paneStatus: (paneId: string, waiting: boolean) =>
    invoke<void>("assistant_pane_status", { paneId, waiting }),
  /** The pane sets as last saved, kept across restarts beside `assistant.json`. */
  panes: () => invoke<AssistantPaneSets>("assistant_panes"),
  setPanes: (panes: AssistantPaneSets) => invoke<void>("assistant_set_panes", { panes }),
};

export function onAssistantSnapshot(handler: (snapshot: AssistantSnapshot) => void) {
  return listen<AssistantSnapshot>("assistant:snapshot", (event) => handler(event.payload));
}

export function onAssistantLog(handler: (entry: AssistantLogEntry) => void) {
  return listen<AssistantLogEntry>("assistant:log", (event) => handler(event.payload));
}

export function onAssistantTool(handler: (call: AssistantToolCall) => void) {
  return listen<AssistantToolCall>("assistant:tool", (event) => handler(event.payload));
}
