/**
 * Handing a pane's conversation to another agent: which panes can, and who
 * they can hand to. Pure functions over store state; the work itself is in
 * `src/state/handoff.ts` and `src-tauri/src/handoff.rs`.
 */

import { isSessionId } from "./launch.ts";
import { isParked } from "./parking.ts";
import type { Agent, AgentAccount, Pane, Project } from "./types.ts";

/**
 * Agents whose conversations Keel can read back. Mirrors `handoff::SOURCES`:
 * each reports its session id through hooks, which is what ties a pane to
 * exactly one conversation.
 */
export const HANDOFF_SOURCES: readonly string[] = ["claude", "codex", "grok", "opencode"];

/** The pane owns a conversation Keel can read. */
export function canHandOff(pane: Pane): boolean {
  return (
    pane.editor === undefined &&
    pane.agentId !== null &&
    HANDOFF_SOURCES.includes(pane.agentId) &&
    pane.sessionReady &&
    pane.sessionId !== null &&
    isSessionId(pane.sessionId)
  );
}

/**
 * Why a handoff can't start, or `null` when it can. The menu never offers one
 * that would fail here, so these are for callers that ask by id (the main
 * agent's `hand_off`) and need the reason in words.
 */
export function handoffProblem(
  paneId: string,
  pane: Pane | undefined,
  source: Agent | undefined,
  targetId: string,
  target: Agent | undefined,
  running: boolean,
): string | null {
  if (!pane) return `There is no pane ${paneId}.`;
  if (!target) return `Keel doesn't know the agent ${targetId}.`;
  if (!source || !canHandOff(pane)) {
    return `${paneId} has no conversation Keel can read and hand off.`;
  }
  if (running) return `${paneId} is already handing off.`;
  return null;
}

/** One agent, and the profiles it could start on. */
export interface HandoffTarget {
  agent: Agent;
  /**
   * Profiles to choose between. Empty: the agent starts on the profile new
   * terminals use, with nothing to choose.
   */
  profiles: { accountId: string | null; label: string }[];
}

/** Installed agents, in catalogue order, each with its profiles. */
export function handoffTargets(agents: Agent[], accounts: AgentAccount[]): HandoffTarget[] {
  return agents
    .filter((agent) => agent.installed && !agent.hidden)
    .map((agent) => {
      const own = agent.accountEnv
        ? accounts.filter((account) => account.agentId === agent.id)
        : [];
      return {
        agent,
        profiles: own.length
          ? [
              { accountId: null, label: "Default" },
              ...own.map((account) => ({ accountId: account.id, label: account.name })),
            ]
          : [],
      };
    });
}

/** "Codex", or "Claude Code (new chat)" when an agent hands to itself. */
export function targetLabel(target: Agent, sourceId: string | null): string {
  return target.id === sourceId ? `${target.name} (new chat)` : target.name;
}

/** The new pane's name: what it carries on with, and from whom. */
export function handoffTitle(title: string, source: string): string {
  const suffix = ` · from ${source}`;
  const room = 60 - suffix.length;
  const base = title.trim() || "Handoff";
  return `${base.length > room ? `${base.slice(0, room - 1).trimEnd()}…` : base}${suffix}`;
}

/**
 * Why a handoff already under way has to stop before it opens anything, or
 * `null` to go on: the project was parked or removed, or the pane handed off
 * from was closed. Asked while the first agent writes its notes and again
 * just before the new pane opens — opening a pane in a parked project wakes
 * every terminal in it, and a parked or closed pane never reports its exit,
 * so nothing else would end the wait for notes.
 */
export function handoffInterrupted(
  projects: readonly Project[],
  projectId: string,
  paneId: string,
): string | null {
  const project = projects.find((item) => item.id === projectId);
  if (!project) return "The project was removed before the handoff finished.";
  if (isParked(project)) {
    return `${project.name} was parked, so the handoff stopped before opening anything. Wake it and hand off again.`;
  }
  if (!project.decks.some((deck) => paneId in deck.panes)) {
    return "The pane was closed before the handoff finished.";
  }
  return null;
}
