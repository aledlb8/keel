/**
 * The main agent, from the window's side.
 *
 * Rust runs the bot and the agent (`assistant.rs`). This store mirrors its
 * state for the Telegram dialog and the footer chip, and does the two jobs only
 * the window can do:
 *
 *  - **Answer the agent's tools.** Projects, panes and terminals live here, so
 *    a tool call arrives as an event and is answered with `assistant_tool_result`.
 *  - **Report on panes.** An agent finishing, stopping to ask something, or
 *    exiting is noticed by the attention tracker here, and passed on with the
 *    end of its screen and whose work it is. Rust decides whether that wakes
 *    the main agent (a pane it started, or passed the user's request to), goes
 *    to the phone as a summary, or goes nowhere.
 */

import { create } from "zustand";

import {
  terminalPress,
  terminalQuiet,
  terminalSettled,
  terminalText,
  terminalType,
} from "@/components/TerminalSurface";
import {
  assistantIpc,
  onAssistantLog,
  onAssistantSnapshot,
  onAssistantTool,
  type AssistantConfigure,
  type AssistantLogEntry,
  type AssistantPaneWhose,
  type AssistantSnapshot,
  type AssistantToolCall,
} from "@/lib/assistant";
import {
  ANSWER_KEYS,
  INTERRUPT_KEYS,
  PANE_KEYS,
  conversationSource,
  describeUsage,
  describeWindows,
  describeWorkspace,
  findProject,
  handoffEvent,
  leftWaiting,
  paneChanges,
  paneFolder,
  paneTitle,
  restoredPaneSets,
} from "@/lib/assistantView";
import { invoke } from "@/lib/invoke";
import { isParked } from "@/lib/parking";
import { buildUsageQueries, type UsageSnapshot } from "@/lib/usage";
import { displaysInOrder } from "@/lib/screens";
import { listPanes } from "@/lib/tree";
import { displays, windowBounds } from "@/lib/windows";
import type { Pane, Project } from "@/lib/types";
import { canAskForNotes, handOff, handoffCheck, type HandoffResult } from "@/state/handoff";
import { keelFocused, useKeel } from "@/state/store";
import { sendToPaneRefusal } from "@/state/typing";

const LOG_LIMIT = 300;
const TAIL_LINES = 40;
/**
 * How still a screen must be before a report reads it: long enough for the
 * hook that announced the edge to finish and the agent to draw its last frame.
 */
const REPORT_SETTLE = { quietMs: 800, maxMs: 6000 };
/** For read_pane, a gap between two repaints is enough. */
const READ_SETTLE = { quietMs: 80, maxMs: 800 };

interface AssistantState {
  snapshot: AssistantSnapshot | null;
  log: AssistantLogEntry[];
  dialogOpen: boolean;
  /** Panes the main agent started. Kept across restarts (`assistant_panes`). */
  delegated: Set<string>;
  /**
   * Panes the user opened that the main agent passed a request to, and owes
   * the outcome of. Cleared when the pane finishes, exits or is interrupted.
   * Kept across restarts too.
   */
  handed: Set<string>;
  openDialog: () => void;
  closeDialog: () => void;
  setToken: (token: string) => Promise<void>;
  configure: (change: AssistantConfigure) => Promise<void>;
  pair: () => Promise<void>;
  unpair: () => Promise<void>;
  newConversation: () => Promise<void>;
  checkVoice: () => Promise<void>;
  stop: () => Promise<void>;
  send: (text: string) => Promise<void>;
  /** Answer the open `ask_user` question with one of its options. */
  answer: (question: number, choice: number) => Promise<void>;
}

export const useAssistant = create<AssistantState>((set) => {
  const apply = (snapshot: AssistantSnapshot) => set({ snapshot });
  return {
    snapshot: null,
    log: [],
    dialogOpen: false,
    delegated: new Set(),
    handed: new Set(),
    openDialog: () => set({ dialogOpen: true }),
    closeDialog: () => set({ dialogOpen: false }),
    setToken: async (token) => apply(await assistantIpc.setToken(token)),
    configure: async (change) => apply(await assistantIpc.configure(change)),
    pair: async () => apply(await assistantIpc.pair()),
    unpair: async () => apply(await assistantIpc.unpair()),
    newConversation: async () => apply(await assistantIpc.newConversation()),
    checkVoice: async () => apply(await assistantIpc.checkVoice()),
    stop: async () => {
      await assistantIpc.stop();
    },
    send: (text) => assistantIpc.send(text),
    answer: (question, choice) => assistantIpc.answer(question, choice),
  };
});

function locate(paneId: string): { project: Project; pane: Pane } | null {
  for (const project of useKeel.getState().projects) {
    for (const deck of project.decks) {
      const pane = deck.panes[paneId];
      if (pane && listPanes(deck.tree).includes(paneId)) return { project, pane };
    }
  }
  return null;
}

function text(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value : "";
}

function terminalPane(paneId: string): { project: Project; pane: Pane } {
  const found = locate(paneId);
  if (!found) throw new Error(`There is no pane ${paneId}. Call list_projects for current ids.`);
  if (found.pane.editor) throw new Error(`${paneId} is an editor pane, not a terminal.`);
  if (isParked(found.project)) {
    throw new Error(`${paneId} is in ${found.project.name}, which is parked: nothing in it runs until the user wakes it.`);
  }
  return found;
}

function mark(list: "delegated" | "handed", paneId: string, on: boolean) {
  if (useAssistant.getState()[list].has(paneId) === on) return;
  useAssistant.setState((state) => {
    const next = new Set(state[list]);
    if (on) next.add(paneId);
    else next.delete(paneId);
    return list === "delegated" ? { delegated: next } : { handed: next };
  });
  savePaneSets();
}

/** Last run's sets are merged in before anything is saved over them. */
let paneSetsLoaded = false;

function savePaneSets() {
  if (!paneSetsLoaded) return;
  const { delegated, handed } = useAssistant.getState();
  void assistantIpc.setPanes({ started: [...delegated], handed: [...handed] }).catch(() => {});
}

/**
 * Bring back the panes the agent started or passed a request to before Keel
 * restarted, once the layout is loaded and it's known which panes still exist.
 * Without them it couldn't close its own panes, and would take their outcomes
 * for the user's.
 */
function restorePaneSets(alive: () => boolean): () => void {
  let stop = () => {};
  const apply = (saved: { started: string[]; handed: string[] }) => {
    if (!alive()) return;
    const state = useAssistant.getState();
    useAssistant.setState(restoredPaneSets(saved, state, (paneId) => locate(paneId) !== null));
    paneSetsLoaded = true;
    savePaneSets();
  };
  // A layout that failed to load has no panes; pruning against it would
  // forget them all, so wait for one that loaded.
  const loaded = () => {
    const keel = useKeel.getState();
    return keel.ready && keel.restoreStatus !== "failed";
  };
  void assistantIpc
    .panes()
    .catch(() => ({ started: [], handed: [] }))
    .then((saved) => {
      if (loaded()) {
        apply(saved);
        return;
      }
      stop = useKeel.subscribe(() => {
        if (!loaded()) return;
        stop();
        apply(saved);
      });
    });
  return () => stop();
}

/** The agent passed a pane the user's request: it now owes them the outcome. */
function markHanded(paneId: string) {
  if (!useAssistant.getState().delegated.has(paneId)) mark("handed", paneId, true);
}

function whoseIs(paneId: string): AssistantPaneWhose {
  const { delegated, handed } = useAssistant.getState();
  if (delegated.has(paneId)) return "started";
  return handed.has(paneId) ? "handed" : "user";
}

async function runTool(call: AssistantToolCall): Promise<string> {
  const args = call.arguments ?? {};
  const keel = useKeel.getState();
  switch (call.name) {
    case "list_projects":
      return describeWorkspace({
        agents: keel.agents,
        projects: keel.projects,
        workspaces: keel.workspaces,
        activeProjectId: keel.activeProjectId,
        status: keel.status,
        exited: keel.exited,
        delegated: useAssistant.getState().delegated,
        handed: useAssistant.getState().handed,
        screens: keel.screens,
      });

    case "list_windows": {
      const [monitors, places] = await Promise.all([displays(), windowBounds()]);
      return describeWindows({
        monitors,
        places,
        screens: keel.screens,
        projects: keel.projects,
        boardOpen: keel.board !== null,
      });
    }

    case "show_deck": {
      const project = findProject(keel.projects, text(args, "project"));
      if (!project) throw new Error(`There is no project ${text(args, "project")}.`);
      const wanted = typeof args.deck === "string" ? args.deck.trim() : "";
      const deck = wanted
        ? project.decks.find((item) => item.id === wanted) ??
          project.decks.find((item) => item.name.toLowerCase() === wanted.toLowerCase())
        : project.decks.length === 1
          ? project.decks[0]
          : undefined;
      if (!deck) {
        throw new Error(
          wanted
            ? `${project.name} has no deck ${wanted}.`
            : `${project.name} has ${project.decks.length} decks; say which.`,
        );
      }
      const where = args.monitor;
      if (where === "main" || where === undefined) {
        keel.showDeckOn(deck.id, null);
        return `${project.name} / ${deck.name} is in the main window.`;
      }
      const index = Number(where);
      const ordered = displaysInOrder(await displays());
      const monitor = Number.isInteger(index) ? ordered[index - 1] : undefined;
      if (!monitor) {
        throw new Error(`There is no monitor ${String(where)}; there are ${ordered.length}. See list_windows.`);
      }
      keel.showDeckOn(deck.id, monitor.name);
      return `${project.name} / ${deck.name} is going on monitor ${index}.`;
    }

    case "read_pane": {
      const paneId = text(args, "pane_id");
      terminalPane(paneId);
      const lines = Math.min(400, Math.max(5, Number(args.lines) || 60));
      await terminalQuiet(paneId, READ_SETTLE);
      const screen = await terminalText(paneId, lines);
      if (screen === null) throw new Error(`${paneId} has no terminal yet.`);
      // Raw: Rust fences it as untrusted on its way to the agent
      // (`assistant_report::read_pane_answer`), as it does every screen.
      return screen;
    }

    case "read_conversation": {
      const paneId = text(args, "pane_id");
      const { project, pane } = terminalPane(paneId);
      const source = conversationSource(paneId, pane, project, keel.agents);
      if (typeof source === "string") throw new Error(source);
      const last = Math.min(20, Math.max(1, Number(args.last_n) || 3));
      return invoke<string>("assistant_conversation", { source, last });
    }

    case "start_agent": {
      const project = findProject(keel.projects, text(args, "project"));
      if (!project) {
        throw new Error(
          `No project matches "${text(args, "project")}". Open projects: ${
            keel.projects.map((item) => item.name).join(", ") || "none"
          }.`,
        );
      }
      const agentId = text(args, "agent").trim() || null;
      const agent = agentId ? keel.agents.find((item) => item.id === agentId) : null;
      if (agentId && !agent) {
        throw new Error(
          `Unknown agent "${agentId}". Installed: ${keel.agents
            .filter((item) => item.installed)
            .map((item) => item.id)
            .join(", ")}.`,
        );
      }
      if (agent && !agent.installed) throw new Error(`${agent.name} isn't installed.`);
      // Opening a pane would wake every terminal in it; that is the user's call.
      if (isParked(project)) {
        throw new Error(`${project.name} is parked. Ask the user to wake it first.`);
      }
      const title = text(args, "title").trim();
      const paneId = keel.addPane(project.id, {
        agentId,
        ...(title ? { title: title.slice(0, 60) } : {}),
      });
      if (!paneId) throw new Error(`Couldn't open a pane in ${project.name}.`);
      mark("delegated", paneId, true);
      const name = agent?.name ?? "a shell";
      const prompt = text(args, "prompt");
      if (!prompt.trim()) {
        return `Opened ${name} in pane ${paneId} (project ${project.name}).`;
      }
      const ready = await terminalSettled(paneId);
      await terminalType(paneId, prompt, true);
      return ready
        ? `Started ${name} in pane ${paneId} (project ${project.name}) and gave it the prompt. You'll get a [Keel] message when it finishes.`
        : `Opened ${name} in pane ${paneId} (project ${project.name}), but it was still starting after 30 seconds; the prompt was typed anyway. Check it with read_pane.`;
    }

    case "pane_changes": {
      const paneId = text(args, "pane_id");
      const { project, pane } = terminalPane(paneId);
      return invoke<string>("assistant_pane_changes", { cwd: paneFolder(pane, project) });
    }

    case "hand_off": {
      const paneId = text(args, "pane_id");
      const { project, pane } = terminalPane(paneId);
      const agentId = text(args, "agent").trim();
      const agent = keel.agents.find((item) => item.id === agentId);
      if (!agent || !agent.installed || agent.hidden) {
        throw new Error(
          `Unknown agent "${agentId}". Installed: ${keel.agents
            .filter((item) => item.installed && !item.hidden)
            .map((item) => item.id)
            .join(", ")}.`,
        );
      }
      const notes = args.ask_for_notes === true;
      // Waiting for the notes takes minutes, longer than the agent's CLI may
      // wait for a tool to answer, and it would hear "failed" while the
      // handoff carried on. So Keel answers at once, and how it came out
      // reaches the agent later the way a pane it started does.
      if (notes && canAskForNotes(paneId)) {
        const problem = handoffCheck(project.id, paneId, agent.id);
        if (problem) throw new Error(problem);
        const from = {
          paneId,
          title: pane.title,
          agent: keel.agents.find((item) => item.id === pane.agentId)?.name ?? pane.agentId ?? "shell",
          project: project.name,
          cwd: paneFolder(pane, project),
        };
        const report = (result: HandoffResult | null) => {
          // The new pane carries on the work for the user: its outcome is owed.
          if (result?.ok) mark("delegated", result.paneId, true);
          void assistantIpc.paneEvent(handoffEvent(from, agent.name, result, keelFocused())).catch(() => {});
        };
        void handOff(project.id, paneId, agent.id, undefined, true).then(report, (error: unknown) =>
          report({ ok: false, reason: error instanceof Error ? error.message : String(error) }),
        );
        return `Handing "${paneTitle(pane.title)}" to ${agent.name}: Keel is asking the agent in ${paneId} for handoff notes first, which can take minutes. You'll get a [Keel] message with the new pane, or with why it didn't work.`;
      }
      const result = await handOff(project.id, paneId, agent.id, undefined, notes);
      if (!result) throw new Error("Keel's main window didn't take the handoff.");
      if (!result.ok) throw new Error(result.reason);
      // The new pane carries on the work for the user: its outcome is owed.
      mark("delegated", result.paneId, true);
      return `Handed "${paneTitle(pane.title)}" to ${result.target} in pane ${result.paneId} (project ${project.name}). ${result.summary} You'll get a [Keel] message when it finishes.`;
    }

    case "send_to_pane": {
      const paneId = text(args, "pane_id");
      terminalPane(paneId);
      const refused = sendToPaneRefusal(paneId);
      if (refused) throw new Error(refused);
      const submit = args.submit !== false;
      const typed = await terminalType(paneId, text(args, "text"), submit);
      if (!typed) throw new Error(`${paneId} has no terminal yet.`);
      if (!submit) return `Typed into ${paneId}.`;
      markHanded(paneId);
      return `Typed into ${paneId} and pressed Enter. You'll get a [Keel] message when it finishes.`;
    }

    case "press_key": {
      const paneId = text(args, "pane_id");
      terminalPane(paneId);
      const key = text(args, "key");
      const bytes = PANE_KEYS[key];
      if (!bytes) throw new Error(`Unknown key "${key}". Keys: ${Object.keys(PANE_KEYS).join(", ")}.`);
      const times = Math.min(10, Math.max(1, Number(args.times) || 1));
      if (!(await terminalPress(paneId, bytes.repeat(times)))) throw new Error(`${paneId} has no terminal yet.`);
      if (ANSWER_KEYS.has(key)) markHanded(paneId);
      else if (INTERRUPT_KEYS.has(key)) mark("handed", paneId, false);
      return `Pressed ${key}${times > 1 ? ` ${times} times` : ""} in ${paneId}. Check the result with read_pane.`;
    }

    case "check_usage": {
      const queries = buildUsageQueries(keel.agents, keel.accounts);
      if (queries.length === 0) return "No signed-in agent Keel can read limits for.";
      const snapshot = await invoke<UsageSnapshot | null>("usage_fetch", { agents: queries });
      return describeUsage(snapshot?.agents ?? [], keel.accounts);
    }

    case "open_project": {
      const path = text(args, "path");
      const name = text(args, "name").trim();
      const project = keel.addProject(path, name || undefined);
      return `Project "${project.name}" is open at ${project.path} (id ${project.id}).`;
    }

    case "focus_pane": {
      const paneId = text(args, "pane_id");
      if (!keel.jumpToPane(paneId)) throw new Error(`There is no pane ${paneId}.`);
      return `Showing ${paneId} in Keel.`;
    }

    case "close_pane": {
      const paneId = text(args, "pane_id");
      const found = locate(paneId);
      if (!found) throw new Error(`There is no pane ${paneId}.`);
      if (!useAssistant.getState().delegated.has(paneId)) {
        throw new Error("Only panes you started can be closed. Ask the user to close this one.");
      }
      keel.dismissPane(found.project.id, paneId);
      mark("delegated", paneId, false);
      return `Closed ${paneId}.`;
    }

    default:
      throw new Error(`Keel doesn't know the tool ${call.name}.`);
  }
}

async function answer(call: AssistantToolCall) {
  try {
    await assistantIpc.toolResult(call.callId, true, await runTool(call));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await assistantIpc.toolResult(call.callId, false, message).catch(() => {});
  }
}

const reports = new Map<string, Promise<void>>();

/** Send one pane's reports in order, however long each waits for its screen. */
function inOrder(paneId: string, task: () => Promise<void>) {
  const run = (reports.get(paneId) ?? Promise.resolve()).then(task).catch(() => {});
  reports.set(paneId, run);
  void run.then(() => {
    if (reports.get(paneId) === run) reports.delete(paneId);
  });
}

/**
 * Pass pane edges to Rust. Restores replay old screens, so they are skipped.
 * The panes the agent is following report with or without a phone; the
 * user's own only go to be texted, so only once a phone is paired.
 */
function watchPanes(): () => void {
  return useKeel.subscribe((state, previous) => {
    if (state.status === previous.status && state.exited === previous.exited) return;
    const snapshot = useAssistant.getState().snapshot;
    if (state.restoreStatus === "restoring" || !snapshot) return;
    const phone = Boolean(snapshot.tokenSet && snapshot.owner);
    const { delegated, handed } = useAssistant.getState();
    for (const change of paneChanges(previous, state, new Set([...delegated, ...handed]))) {
      const found = locate(change.paneId);
      if (!found || found.pane.editor || found.pane.agentId === null) continue;
      if (change.kind !== "exited" && !found.pane.resumeAgent) continue;
      const whose = whoseIs(change.paneId);
      if (whose === "user" && !phone) continue;
      // A handed pane owes one outcome. A question on the way isn't it.
      if (whose === "handed" && change.kind !== "waiting") mark("handed", change.paneId, false);
      const event = {
        kind: change.kind,
        paneId: change.paneId,
        title: found.pane.title,
        agent:
          state.agents.find((item) => item.id === found.pane.agentId)?.name ?? found.pane.agentId,
        project: found.project.name,
        whose,
        windowFocused: keelFocused(),
        cwd: paneFolder(found.pane, found.project),
      };
      inOrder(change.paneId, async () => {
        await terminalQuiet(change.paneId, REPORT_SETTLE);
        await assistantIpc.paneEvent({
          ...event,
          tail: (await terminalText(change.paneId, TAIL_LINES)) ?? "",
        });
      });
    }
    // Behind any report still on its way, so a question answered meanwhile is
    // known to be answered when its turn comes.
    for (const paneId of leftWaiting(previous, state)) {
      inOrder(paneId, () => assistantIpc.paneStatus(paneId, false));
    }
  });
}

/**
 * Tell Rust whenever any Keel window gains or loses focus. A report Keel
 * raises itself goes to Keel's window while the user is here, and to the
 * phone once Keel has been in the background a while; Rust keeps the clock.
 */
function watchFocus(): () => void {
  let last: boolean | null = null;
  const sync = () => {
    const focused = keelFocused();
    if (focused === last) return;
    last = focused;
    void assistantIpc.focus(focused).catch(() => {});
  };
  sync();
  window.addEventListener("focus", sync);
  window.addEventListener("blur", sync);
  // A deck in a window of its own reports its focus through the store.
  const stop = useKeel.subscribe((state, previous) => {
    if (state.windowFocus !== previous.windowFocus) sync();
  });
  return () => {
    window.removeEventListener("focus", sync);
    window.removeEventListener("blur", sync);
    stop();
  };
}

/** Load state, follow Rust's events, and start answering tool calls. */
export function startAssistant(): () => void {
  let alive = true;
  const stops: Array<() => void> = [];
  const keep = (promise: Promise<() => void>) => {
    void promise.then((stop) => (alive ? stops.push(stop) : stop()));
  };

  keep(onAssistantSnapshot((snapshot) => useAssistant.setState({ snapshot })));
  keep(
    onAssistantLog((entry) =>
      useAssistant.setState((state) => ({
        log: [...state.log, entry].slice(-LOG_LIMIT),
      })),
    ),
  );
  keep(onAssistantTool((call) => void answer(call)));
  void Promise.all([assistantIpc.snapshot(), assistantIpc.log()])
    .then(([snapshot, log]) => {
      if (alive) useAssistant.setState({ snapshot, log });
    })
    .catch(() => {});
  const stopPanes = watchPanes();
  const stopFocus = watchFocus();
  const stopRestore = restorePaneSets(() => alive);

  return () => {
    alive = false;
    stopPanes();
    stopFocus();
    stopRestore();
    for (const stop of stops) stop();
  };
}
