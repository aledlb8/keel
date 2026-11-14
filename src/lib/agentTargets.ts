/**
 * The agent panes words can be sent to, and what sending does to each.
 *
 * Only a pane with a live agent CLI in it is a target: a plain shell would run
 * whatever it was handed as a command. A target at rest takes a message now;
 * one that is working gets it queued for when its turn ends (see
 * `followUps`), and one asking a question gets it held until that is
 * answered — typing into the question would answer it.
 */

import { agentSignal } from "./agentActivity.ts";
import { awakeProjects } from "./parking.ts";
import { runsAgent } from "./terminalKeys.ts";
import { listPanes } from "./tree.ts";
import type { PaneStatus, Project } from "./types.ts";

export interface AgentTarget {
  paneId: string;
  projectId: string;
  projectName: string;
  deckId: string;
  deckName: string;
  deckIndex: number;
  agentId: string;
  title: string;
  status: PaneStatus;
}

/**
 * Every live agent pane, in sidebar order and each deck's reading order. A
 * parked project's are not live: parking clears their exits and statuses, so
 * they would look at rest, and typing into one would fail.
 */
export function agentTargets(
  projects: Project[],
  exited: Record<string, true>,
  status: Record<string, PaneStatus>,
): AgentTarget[] {
  const targets: AgentTarget[] = [];
  for (const project of awakeProjects(projects)) {
    project.decks.forEach((deck, deckIndex) => {
      for (const paneId of listPanes(deck.tree)) {
        const pane = deck.panes[paneId];
        if (!pane || !runsAgent(pane, paneId in exited) || !pane.agentId) continue;
        targets.push({
          paneId,
          projectId: project.id,
          projectName: project.name,
          deckId: deck.id,
          deckName: deck.name,
          deckIndex,
          agentId: pane.agentId,
          title: pane.title,
          status: status[paneId] ?? "idle",
        });
      }
    });
  }
  return targets;
}

/**
 * Which target a composer starts on: the agent you were in most recently, then
 * the one focused on the deck in front, then the first there is.
 */
export function defaultTarget(
  targets: AgentTarget[],
  lastFocused: Record<string, number>,
  focused: string | null,
): string | null {
  let best: AgentTarget | null = null;
  for (const target of targets) {
    const at = lastFocused[target.paneId];
    if (at === undefined) continue;
    if (!best || at > (lastFocused[best.paneId] ?? 0)) best = target;
  }
  if (best) return best.paneId;
  if (focused && targets.some((target) => target.paneId === focused)) return focused;
  return targets[0]?.paneId ?? null;
}

/** What sending to a pane does right now. */
export type Delivery = "now" | "queue" | "hold";

export function deliveryFor(status: PaneStatus): Delivery {
  if (status === "working") return "queue";
  if (status === "waiting") return "hold";
  return "now";
}

export function deliveryLabel(delivery: Delivery): string {
  switch (delivery) {
    case "now":
      return "Sends now";
    case "queue":
      return "Queues";
    case "hold":
      return "Queues, held";
  }
}

/** The panes "Send to several panes" starts with ticked: the deck's agents at rest. */
export function broadcastPicks(targets: AgentTarget[], deckId: string | null): string[] {
  return targets
    .filter((target) => target.deckId === deckId && deliveryFor(target.status) === "now")
    .map((target) => target.paneId);
}

/** Targets grouped by project and deck, in order, for a checklist. */
export function groupTargets(
  targets: AgentTarget[],
): { projectId: string; projectName: string; deckId: string; deckName: string; deckIndex: number; targets: AgentTarget[] }[] {
  const groups: ReturnType<typeof groupTargets> = [];
  for (const target of targets) {
    const last = groups[groups.length - 1];
    if (last && last.deckId === target.deckId) last.targets.push(target);
    else {
      groups.push({
        projectId: target.projectId,
        projectName: target.projectName,
        deckId: target.deckId,
        deckName: target.deckName,
        deckIndex: target.deckIndex,
        targets: [target],
      });
    }
  }
  return groups;
}

/**
 * Agents whose composer Keel can recognise on screen (`agentSignal`). For any
 * other, a quiet screen after start-up is the best sign there is.
 */
const READABLE = new Set([
  "claude",
  "codex",
  "gemini",
  "opencode",
  "grok",
  "cursor-agent",
  "crush",
  "aider",
  "goose",
]);

/**
 * Is a freshly started agent sitting at its prompt, from the bottom of its
 * screen? `null` when this agent's screen can't be read, so the caller falls
 * back on the screen having gone quiet. A sign-in screen, a trust question or
 * a menu is not a prompt, and a first message typed into one would be lost.
 */
export function composerReady(agentId: string, lines: string[]): boolean | null {
  if (!READABLE.has(agentId)) return null;
  return agentSignal(agentId, { lines, cursorLine: -1 }) === "ready";
}
