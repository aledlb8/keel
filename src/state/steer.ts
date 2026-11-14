/**
 * Getting words into agent panes without retyping them.
 *
 * Three composers share this: "Send to agent…" (a reference to what you are
 * looking at, and a note), "Send when it finishes…" (a pane's follow-up
 * queue, `state/followUps.ts`) and "Send to several panes…". Each opens from
 * a menu or a shortcut in whichever window you are in; the typing itself is
 * done by the main window, which can reach a pane wherever it is drawn —
 * another window, or a deck that is not on screen — the way hand-off and the
 * Telegram agent do (`terminalType`).
 *
 * Also here: which agent you were in last, so a composer starts on it, and
 * the first prompt for agents opened from Add terminals.
 */

import { toast } from "sonner";
import { create } from "zustand";

import { focusTerminal } from "@/components/Island";
import { terminalSettled, terminalText, terminalType } from "@/components/TerminalSurface";
import type { AgentRef } from "@/lib/agentMessage";
import { agentTargets, composerReady, deliveryFor } from "@/lib/agentTargets";
import { lookingAt } from "@/lib/island";
import { askMain, inScreen, runsInMain } from "@/lib/mirror";
import { ptyQuiet } from "@/lib/pty";
import { mainDeckOf } from "@/lib/screens";
import { runsAgent } from "@/lib/terminalKeys";
import { listPanes } from "@/lib/tree";
import { queueFollowUp } from "@/state/followUps";
import { agentSeen, deckOfPane, draftSince, useKeel, type PaneSpec } from "@/state/store";
import { agentMissing, missingAgentReason } from "@/state/typing";

/** Why a message was queued rather than typed now. */
const TYPING_HELD =
  "You were typing in its prompt, so it waits until you send or clear that.";

export type SteerDialog =
  | { kind: "send"; projectId: string; refs: AgentRef[] }
  | { kind: "followUp"; paneId: string }
  | { kind: "broadcast"; projectId: string | null; deckId: string | null };

interface SteerState {
  dialog: SteerDialog | null;
  /** Counts openings, so each starts from a clean composer. */
  serial: number;
  /** Put the keyboard back where it was when the composer opened. */
  restore: (() => void) | null;
}

export const useSteer = create<SteerState>(() => ({ dialog: null, serial: 0, restore: null }));

/** Where the keyboard is now, as something to go back to. */
function rememberFocus(): () => void {
  const element = document.activeElement;
  return () => {
    if (element instanceof HTMLElement && element.isConnected) element.focus();
  };
}

/**
 * Open a composer. Called from a menu, it waits for the menu to close and
 * hand focus back first, so that is where focus returns to afterwards.
 */
function open(dialog: SteerDialog, restore?: () => void) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      useSteer.setState((state) => ({
        dialog,
        serial: state.serial + 1,
        restore: restore ?? rememberFocus(),
      }));
    }),
  );
}

export function closeSteer() {
  const { restore } = useSteer.getState();
  useSteer.setState({ dialog: null, restore: null });
  if (restore) requestAnimationFrame(restore);
}

/** The project whose folder the files and git panels are showing. */
export function projectAt(root: string | null): string | null {
  if (!root) return null;
  const state = useKeel.getState();
  const matches = state.projects.filter((project) => project.path === root);
  return (
    matches.find((project) => project.id === state.activeProjectId)?.id ?? matches[0]?.id ?? null
  );
}

/** "Send to agent…" with what you are looking at. */
export function openSendToAgent(
  projectId: string | null,
  refs: AgentRef[],
  restore?: () => void,
) {
  if (!projectId || refs.length === 0) return;
  open({ kind: "send", projectId, refs }, restore);
}

/** "Send when it finishes…" for one agent pane. */
export function openFollowUp(paneId: string, restore?: () => void) {
  open({ kind: "followUp", paneId }, restore);
}

/** "Send to several panes…", starting from the project and deck in front. */
export function openBroadcast(projectId?: string | null, deckId?: string | null) {
  const state = useKeel.getState();
  const project = state.projects.find((item) => item.id === (projectId ?? state.activeProjectId));
  open({
    kind: "broadcast",
    projectId: project?.id ?? null,
    deckId: deckId ?? mainDeckOf(project ?? null, state.screens)?.id ?? project?.activeDeckId ?? null,
  });
}

// ---- Which agent you were in last ------------------------------------------

/** When each agent pane last had the keyboard, in this window's view of it. */
const lastFocused: Record<string, number> = {};

export function focusHistory(): Record<string, number> {
  return lastFocused;
}

/** Follow which terminal has the keyboard, here and in other windows. */
export function startFocusHistory(): () => void {
  let seen: (string | null)[] = [];
  const note = () => {
    const state = useKeel.getState();
    const now = [lookingAt(state.projects, state.activeProjectId), state.windowFocus?.paneId ?? null];
    for (const paneId of now) {
      if (paneId && !seen.includes(paneId)) lastFocused[paneId] = Date.now();
    }
    seen = now;
  };
  note();
  return useKeel.subscribe((state, previous) => {
    if (
      state.projects !== previous.projects ||
      state.activeProjectId !== previous.activeProjectId ||
      state.windowFocus !== previous.windowFocus
    ) {
      note();
    }
  });
}

// ---- Typing -------------------------------------------------------------------

function paneOf(paneId: string) {
  const state = useKeel.getState();
  for (const project of state.projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (pane) return { project, pane };
  }
  return null;
}

function titleOf(paneId: string): string {
  return paneOf(paneId)?.pane.title ?? "the pane";
}

/**
 * Type a message into an agent pane. `send` submits it; `insert` leaves it in
 * the prompt and gives that pane the keyboard, to go on writing.
 */
export async function deliverMessage(
  paneId: string,
  text: string,
  mode: "send" | "insert",
): Promise<void> {
  if (inScreen()) {
    askMain("steer:deliver", [paneId, text, mode]);
    return;
  }
  const found = paneOf(paneId);
  if (!found || !runsAgent(found.pane, paneId in useKeel.getState().exited)) {
    toast.error("That agent isn't running any more");
    return;
  }
  if (agentMissing(paneId)) {
    toast.error(`Nothing was sent to ${found.pane.title}`, { description: missingAgentReason(paneId) });
    return;
  }
  // Sent now, it would go after what you are writing there and take it
  // along. Queued, it waits for that; Insert means to add to it, so it does.
  if (mode === "send" && draftSince(paneId) !== null) {
    if (queueFollowUp(paneId, text)) {
      toast.success(`Queued for ${found.pane.title}`, { description: TYPING_HELD });
    }
    return;
  }
  const typed = await terminalType(paneId, text, mode === "send");
  if (!typed) {
    toast.error(`Couldn't type into ${found.pane.title}`, { description: "Its terminal isn't ready yet." });
    return;
  }
  if (mode === "insert") {
    useKeel.getState().jumpToPane(paneId);
    focusTerminal(paneId);
  }
}

runsInMain("steer:deliver", (paneId: string, text: string, mode: "send" | "insert") =>
  deliverMessage(paneId, text, mode),
);

/**
 * One prompt to several agents: typed now into those at rest, queued for the
 * rest. Never a plain shell, which would run it.
 */
export async function broadcast(paneIds: string[], text: string): Promise<void> {
  if (inScreen()) {
    askMain("steer:broadcast", [paneIds, text]);
    return;
  }
  const message = text.trim();
  if (!message) return;
  const state = useKeel.getState();
  const targets = new Map(
    agentTargets(state.projects, state.exited, state.status).map((target) => [target.paneId, target]),
  );
  let sent = 0;
  let queued = 0;
  let missed = 0;
  await Promise.all(
    paneIds.map(async (paneId) => {
      const target = targets.get(paneId);
      // Saved as an agent pane, but no agent has been seen in it: a shell.
      if (!target || agentMissing(paneId)) {
        missed += 1;
        return;
      }
      // A pane you are typing in gets it queued, held until you send that.
      if (deliveryFor(target.status) === "now" && draftSince(paneId) === null) {
        if (await terminalType(paneId, message, true)) sent += 1;
        else missed += 1;
      } else if (queueFollowUp(paneId, message)) {
        queued += 1;
      } else {
        missed += 1;
      }
    }),
  );
  const parts = [
    sent ? `Sent to ${sent} ${sent === 1 ? "agent" : "agents"}` : null,
    queued ? `queued for ${queued}` : null,
  ].filter(Boolean);
  const summary = parts.join(", ");
  if (missed > 0) {
    toast.warning(summary ? `${summary[0]!.toUpperCase()}${summary.slice(1)}` : "Nothing was sent", {
      description: `${missed} ${missed === 1 ? "pane wasn't" : "panes weren't"} running an agent, so nothing was typed there.`,
    });
  } else if (summary) {
    toast.success(`${summary[0]!.toUpperCase()}${summary.slice(1)}`);
  }
}

runsInMain("steer:broadcast", (paneIds: string[], text: string) => broadcast(paneIds, text));

// ---- A first prompt for new agents ------------------------------------------

/**
 * How long a new agent gets to reach its prompt. Long enough for a slow first
 * start; past it, the agent is probably asking for a sign-in or for the
 * folder to be trusted, and a prompt typed there would be lost.
 */
const FIRST_PROMPT_TIMEOUT_MS = 60_000;
const COMPOSER_POLL_MS = 500;
/** As quiet as hand-off's settle asks for, once the agent itself is running. */
const COMPOSER_QUIET_MS = 1_200;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a freshly started agent to sit at its prompt: the CLI itself is
 * running — not only the shell it is typed into, which would run the prompt
 * as a command — its screen has gone quiet, and, for an agent whose screen
 * Keel can read, what is on it is the prompt.
 */
async function untilComposer(paneId: string): Promise<"ready" | "timeout" | "gone"> {
  const deadline = Date.now() + FIRST_PROMPT_TIMEOUT_MS;
  // The same wait hand-off uses: it has printed, and gone quiet.
  if (!(await terminalSettled(paneId, { maxMs: FIRST_PROMPT_TIMEOUT_MS }))) {
    return paneOf(paneId) ? "timeout" : "gone";
  }
  while (Date.now() < deadline) {
    const found = paneOf(paneId);
    if (!found || !runsAgent(found.pane, paneId in useKeel.getState().exited) || !found.pane.agentId) {
      return "gone";
    }
    const quiet = agentSeen(paneId) ? await ptyQuiet(paneId).catch(() => null) : null;
    if (quiet !== null && quiet >= COMPOSER_QUIET_MS) {
      const screen = await terminalText(paneId, 40);
      if (screen !== null && composerReady(found.pane.agentId, screen.split("\n")) !== false) {
        return "ready";
      }
    }
    await pause(COMPOSER_POLL_MS);
  }
  return "timeout";
}

async function firstPrompt(paneId: string, prompt: string) {
  const outcome = await untilComposer(paneId);
  if (outcome === "gone") return;
  if (outcome === "timeout") {
    toast.warning(`Didn't send the first prompt to ${titleOf(paneId)}`, {
      description:
        "It wasn't at its prompt after a minute. It may be waiting for you to sign in or to trust the folder.",
      action: { label: "Send it now", onClick: () => void deliverMessage(paneId, prompt, "send") },
    });
    return;
  }
  await terminalType(paneId, prompt, true);
}

/**
 * Open terminals, and give every agent among them `prompt` once it is at its
 * prompt. Shells get nothing: they would run it.
 */
export function openWithFirstPrompt(
  projectId: string,
  specs: PaneSpec[],
  deckId: string | undefined,
  prompt: string,
) {
  if (inScreen()) {
    askMain("steer:launch", [projectId, specs, deckId ?? null, prompt]);
    return;
  }
  const keel = useKeel.getState();
  const before = new Set(
    keel.projects
      .find((project) => project.id === projectId)
      ?.decks.flatMap((deck) => listPanes(deck.tree)) ?? [],
  );
  keel.addPanes(projectId, specs, deckId);
  const message = prompt.trim();
  if (!message) return;
  const project = useKeel.getState().projects.find((item) => item.id === projectId);
  for (const deck of project?.decks ?? []) {
    for (const paneId of listPanes(deck.tree)) {
      if (before.has(paneId) || !deck.panes[paneId]?.agentId) continue;
      void firstPrompt(paneId, message);
    }
  }
}

runsInMain(
  "steer:launch",
  (projectId: string, specs: PaneSpec[], deckId: string | null, prompt: string) =>
    openWithFirstPrompt(projectId, specs, deckId ?? undefined, prompt),
);
