/**
 * How the main agent sees Keel. Pure functions over store state, so what the
 * agent is told can be tested without a window.
 *
 * Everything here becomes text in a model's context and, through /status, a
 * message on a phone. It names things the way the sidebar does, and gives ids
 * only where the agent needs one to act.
 */

import type { AssistantPaneEvent } from "./assistant.ts";
import { isParked, parkedCounts, parkedSummary } from "./parking.ts";
import { HANDOFF_SOURCES, canHandOff } from "./handoff.ts";
import { listPanes } from "./tree.ts";
import { displayAt, displaysInOrder, MAIN_WINDOW, screenIdOf, sameDisplay } from "./screens.ts";
import type {
  Agent,
  AgentAccount,
  Display,
  Pane,
  PaneStatus,
  Project,
  Screen,
  WindowBounds,
  Workspace,
} from "./types.ts";
import { formatPercent, formatReset, profileLabel, windowName, type AgentUsage } from "./usage.ts";

export interface WorkspaceView {
  agents: Agent[];
  projects: Project[];
  workspaces: Workspace[];
  activeProjectId: string | null;
  status: Record<string, PaneStatus>;
  exited: Record<string, true>;
  /** Panes the main agent started. */
  delegated: ReadonlySet<string>;
  /** Panes the user opened that the main agent passed a request to. */
  handed: ReadonlySet<string>;
  /** Decks in windows of their own. */
  screens?: readonly Screen[] | undefined;
}

const STATUS_WORDS: Record<PaneStatus, string> = {
  idle: "idle",
  working: "working",
  waiting: "waiting for input",
  done: "done",
  // Reported like a finished turn: the agent is back at its prompt.
  failed: "done",
};

function agentName(agents: Agent[], id: string | null): string {
  if (id === null) return "shell";
  return agents.find((agent) => agent.id === id)?.name ?? id;
}

/** The longest a pane's title runs in what the main agent reads. */
const TITLE_CHARS = 60;

/**
 * A pane's title as the main agent reads it. The program in a pane sets its
 * own terminal title, so it could say anything: it is cut to one short line,
 * with nothing left that could pass for a tag, a `[Keel]` line, code or the
 * end of its quotes (angle and square brackets, braces, backticks and double
 * quotes become spaces). Mirrors `assistant_report::pane_title`.
 */
export function paneTitle(title: string): string {
  const line = title
    .replace(/[\p{Cc}<>[\]{}`"]/gu, " ")
    .split(/\s+/u)
    .filter(Boolean)
    .join(" ");
  if (!line) return "untitled";
  const chars = [...line];
  if (chars.length <= TITLE_CHARS) return line;
  return `${chars.slice(0, TITLE_CHARS - 1).join("").trimEnd()}…`;
}

/** Everything open, as a short indented outline. */
export function describeWorkspace(view: WorkspaceView): string {
  const lines: string[] = [];
  const startable = view.agents.filter((agent) => agent.installed && !agent.hidden);
  lines.push(
    startable.length
      ? `Agents you can start: ${startable.map((agent) => `${agent.id} (${agent.name})`).join(", ")}`
      : "No agent CLIs are installed.",
  );

  if (view.projects.length === 0) {
    lines.push("", "No projects are open in Keel.");
    return lines.join("\n");
  }

  const grouped = new Map<string, string>();
  for (const workspace of view.workspaces) {
    for (const id of workspace.projectIds) grouped.set(id, workspace.name);
  }

  for (const project of view.projects) {
    lines.push("");
    const notes = [
      project.id === view.activeProjectId ? "on screen" : null,
      grouped.has(project.id) ? `workspace ${grouped.get(project.id)}` : null,
    ].filter(Boolean);
    if (isParked(project)) notes.push("parked");
    lines.push(
      `Project "${project.name}" — ${project.path}${notes.length ? ` (${notes.join(", ")})` : ""}`,
    );
    // Nothing in a parked project runs, so it has no pane to read or type
    // into. Only the user wakes it.
    if (isParked(project)) {
      const counts = parkedCounts(project);
      lines.push(
        counts.terminals > 0
          ? `  Parked: ${parkedSummary(counts)} None of them runs until the user wakes the project.`
          : "  Parked, with no terminals in it.",
      );
      continue;
    }
    const many = project.decks.length > 1;
    let empty = true;
    for (const deck of project.decks) {
      const ids = listPanes(deck.tree);
      if (ids.length === 0) continue;
      empty = false;
      const away = view.screens?.some((screen) => screen.deckId === deck.id) ?? false;
      if (many || away) {
        lines.push(`  Deck "${deck.name}" (id ${deck.id}${away ? ", in a window of its own" : ""})`);
      }
      for (const id of ids) {
        const pane = deck.panes[id];
        if (!pane) continue;
        const indent = many ? "    " : "  ";
        if (pane.editor) {
          lines.push(`${indent}- ${id}: editor (${pane.editor.tabs.length} file tab(s))`);
          continue;
        }
        const state =
          id in view.exited
            ? "exited"
            : pane.agentId === null || !pane.resumeAgent
              ? "shell prompt"
              : STATUS_WORDS[view.status[id] ?? "idle"];
        const running =
          pane.agentId !== null && pane.resumeAgent ? agentName(view.agents, pane.agentId) : "shell";
        const extras = [
          pane.cwd && pane.cwd !== project.path ? `in ${pane.cwd}` : null,
          view.delegated.has(id)
            ? "started by you"
            : view.handed.has(id)
              ? "you passed it a request"
              : null,
        ].filter(Boolean);
        lines.push(
          `${indent}- ${id}: ${running}, ${state}, "${paneTitle(pane.title)}"${extras.length ? ` (${extras.join(", ")})` : ""}`,
        );
      }
    }
    if (empty) lines.push("  (no panes)");
  }
  return lines.join("\n");
}

export interface WindowsView {
  monitors: readonly Display[];
  /** Every Keel window's place, by label. Minimized windows are left out. */
  places: ReadonlyMap<string, WindowBounds>;
  screens: readonly Screen[];
  projects: readonly Project[];
  boardOpen: boolean;
}

/**
 * The monitors, left to right, and what each Keel window on them shows. The
 * numbers are what `show_deck` takes.
 */
export function describeWindows(view: WindowsView): string {
  const ordered = displaysInOrder(view.monitors);
  if (ordered.length === 0) return "Keel can't see any monitors.";
  const deckName = (screen: Screen) => {
    const project = view.projects.find((item) => item.id === screen.projectId);
    const deck = project?.decks.find((item) => item.id === screen.deckId);
    return project && deck ? `${project.name} / ${deck.name} (deck ${deck.id})` : "a deck";
  };
  const lines = ["Monitors, left to right:"];
  ordered.forEach((monitor, index) => {
    const here: string[] = [];
    for (const [label, bounds] of view.places) {
      if (!sameDisplay(displayAt(view.monitors, bounds), monitor)) continue;
      if (label === MAIN_WINDOW) here.push("the main window");
      else if (label === "board") here.push("the agent board");
      else {
        const screen = view.screens.find((item) => item.id === screenIdOf(label));
        if (screen) here.push(`a window showing ${deckName(screen)}`);
      }
    }
    lines.push(
      `${index + 1}. ${monitor.width}x${monitor.height}${monitor.primary ? ", primary" : ""}: ${
        here.length ? here.join("; ") : "nothing of Keel's"
      }`,
    );
  });
  const hidden = view.screens.filter((screen) => !view.places.has(`screen-${screen.id}`));
  for (const screen of hidden) lines.push(`Minimized: a window showing ${deckName(screen)}.`);
  if (!view.places.has(MAIN_WINDOW)) lines.push("The main window is minimized.");
  if (!view.boardOpen) lines.push("The agent board is closed.");
  return lines.join("\n");
}

function normal(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** A project by id, name or folder, ignoring case. */
export function findProject(projects: Project[], query: string): Project | null {
  const wanted = query.trim();
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  return (
    projects.find((project) => project.id === wanted) ??
    projects.find((project) => project.name.toLowerCase() === lower) ??
    projects.find((project) => normal(project.path) === normal(wanted)) ??
    projects.find((project) => normal(project.path).endsWith(`/${lower}`)) ??
    null
  );
}

export type PaneEventKind = "done" | "waiting" | "exited";

export interface PaneChange {
  paneId: string;
  kind: PaneEventKind;
}

/**
 * Edges worth telling the main agent or the phone about, between two readings
 * of pane status. A pane the agent is waiting on (one it started, or passed a
 * request to) also counts as finished when it stops working while you watch
 * it — the tracker never calls that `done`.
 */
export function paneChanges(
  before: { status: Record<string, PaneStatus>; exited: Record<string, true> },
  after: { status: Record<string, PaneStatus>; exited: Record<string, true> },
  followed: ReadonlySet<string>,
): PaneChange[] {
  const changes: PaneChange[] = [];
  for (const [paneId, current] of Object.entries(after.status)) {
    const previous = before.status[paneId] ?? "idle";
    if (previous === current) continue;
    if (current === "done" || current === "failed") changes.push({ paneId, kind: "done" });
    else if (current === "waiting") changes.push({ paneId, kind: "waiting" });
    else if (current === "idle" && previous === "working" && followed.has(paneId)) {
      changes.push({ paneId, kind: "done" });
    }
  }
  for (const paneId of Object.keys(after.exited)) {
    if (!(paneId in before.exited)) changes.push({ paneId, kind: "exited" });
  }
  return changes;
}

/**
 * Panes that were waiting for input and no longer are: answered, or closed.
 * A report about their question still queued for the main agent is moot.
 */
export function leftWaiting(
  before: { status: Record<string, PaneStatus> },
  after: { status: Record<string, PaneStatus> },
): string[] {
  return Object.entries(before.status)
    .filter(([paneId, status]) => status === "waiting" && after.status[paneId] !== "waiting")
    .map(([paneId]) => paneId);
}

/**
 * The main agent's pane sets as saved last run, kept to panes that still
 * exist, and added to whatever it has marked since this run began.
 */
export function restoredPaneSets(
  saved: { started: readonly string[]; handed: readonly string[] },
  current: { delegated: ReadonlySet<string>; handed: ReadonlySet<string> },
  exists: (paneId: string) => boolean,
): { delegated: Set<string>; handed: Set<string> } {
  const delegated = new Set([...saved.started.filter(exists), ...current.delegated]);
  const handed = new Set(
    [...saved.handed.filter(exists), ...current.handed].filter((id) => !delegated.has(id)),
  );
  return { delegated, handed };
}

/**
 * The folder a pane works in: its own, or its project's. What `pane_changes`
 * reads and a report's change summary comes from.
 */
export function paneFolder(pane: Pane, project: Project): string {
  return pane.cwd ?? project.path;
}

/** The pane a handoff starts from, as its report names it. */
export interface HandoffFrom {
  paneId: string;
  title: string;
  /** The agent in it, by name. */
  agent: string;
  project: string;
  cwd: string;
}

/**
 * How a handoff the main agent started, and was answered about at once, came
 * out: the report Rust queues for it, as it does for a pane the agent started.
 * `result` is the new pane, why there is none, or `null` when the main window
 * didn't take the handoff.
 */
export function handoffEvent(
  from: HandoffFrom,
  targetName: string,
  result: { ok: true; paneId: string; target: string; summary: string } | { ok: false; reason: string } | null,
  windowFocused: boolean,
): AssistantPaneEvent {
  const title = paneTitle(from.title);
  const common = {
    title: from.title,
    project: from.project,
    whose: "started" as const,
    tail: "",
    windowFocused,
    cwd: from.cwd,
  };
  if (result?.ok) {
    return {
      ...common,
      kind: "handoff",
      paneId: result.paneId,
      agent: result.target,
      detail: `Handed "${title}" (pane ${from.paneId}) to ${result.target} in pane ${result.paneId} (project ${from.project}). ${result.summary}`,
    };
  }
  const reason = result ? result.reason : "Keel's main window didn't take the handoff.";
  return {
    ...common,
    kind: "handoffFailed",
    paneId: from.paneId,
    agent: from.agent,
    detail: `Couldn't hand "${title}" (pane ${from.paneId}) to ${targetName}: ${reason}`,
  };
}

/** What Rust needs to find a pane's conversation (`handoff::Source`). */
export interface ConversationSource {
  agentId: string;
  agentName: string;
  accountId: string | null;
  sessionId: string;
  cwd: string;
  title: string;
}

/**
 * Where `read_conversation` reads a pane's conversation from, or why it
 * can't, pointing the agent at `read_pane` instead. The same panes a handoff
 * can start from: the CLI reported which conversation is the pane's.
 */
export function conversationSource(
  paneId: string,
  pane: Pane,
  project: Project,
  agents: Agent[],
): ConversationSource | string {
  if (pane.agentId === null) return `${paneId} is a shell, not an agent. Use read_pane.`;
  const name = agentName(agents, pane.agentId);
  if (!HANDOFF_SOURCES.includes(pane.agentId)) {
    return `Keel can't read ${name}'s conversations. Use read_pane for its screen.`;
  }
  if (!canHandOff(pane) || pane.sessionId === null) {
    return `${paneId} has no conversation linked to it yet. Use read_pane for its screen.`;
  }
  return {
    agentId: pane.agentId,
    agentName: name,
    accountId: pane.accountId,
    sessionId: pane.sessionId,
    cwd: paneFolder(pane, project),
    title: pane.title,
  };
}

const DIGITS = Array.from({ length: 9 }, (_, index) => `${index + 1}`);

/**
 * The keys the agent may press in a pane, as the bytes a terminal sends.
 * Digits are keys, not text: agents' menus pick an option on its number, but
 * ignore the same digit pasted by `send_to_pane`.
 */
export const PANE_KEYS: Record<string, string> = {
  escape: "\x1b",
  ctrl_c: "\x03",
  enter: "\r",
  tab: "\t",
  shift_tab: "\x1b[Z",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  backspace: "\x7f",
  ...Object.fromEntries(DIGITS.map((digit) => [digit, digit])),
};

/** Keys that give a pane the user's choice, so its outcome is owed to them. */
export const ANSWER_KEYS: ReadonlySet<string> = new Set(["enter", ...DIGITS]);

/** Keys that stop what a pane was doing, so nothing is owed any more. */
export const INTERRUPT_KEYS: ReadonlySet<string> = new Set(["escape", "ctrl_c"]);

/**
 * Plan limits as the agent reads them: one line per login, each window with
 * how much is used and when it resets.
 */
export function describeUsage(
  usage: AgentUsage[],
  accounts: AgentAccount[],
  now = Date.now(),
): string {
  if (usage.length === 0) return "Keel couldn't read usage for any signed-in agent.";
  return usage
    .map((item) => {
      const profile = item.accountId ? ` (${profileLabel(item.accountId, accounts)})` : "";
      const plan = item.plan ? `, ${item.plan}` : "";
      const head = `${item.name}${profile}${plan}`;
      if (item.status !== "ok") return `${head}: couldn't read it (${item.error ?? "unknown error"}).`;
      if (item.windows.length === 0) return `${head}: no limits reported.`;
      const windows = item.windows.map((window) => {
        const reset = formatReset(window.resetsAt, now);
        return `${windowName(window.label)} ${formatPercent(window.usedPercent)} used${
          reset ? `, resets in ${reset}` : ""
        }`;
      });
      return `${head}: ${windows.join("; ")}.`;
    })
    .join("\n");
}
