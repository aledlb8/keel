/**
 * Does Claude Code's http hook actually reach Keel? (Preferences → Agents,
 * "Hear from Claude Code without starting a process".)
 *
 * The switch cannot be tried before it is on: the file it changes is read by
 * every Claude session, and an http hook that never arrives looks like an idle
 * pane. Worse, SessionStart still comes through the helper, which tells the
 * pane's runtime that hooks work and stops it reading the screen. So this
 * watches on its own: a Claude pane that visibly runs a turn — Enter, then
 * Claude's busy line on the screen — must hear an http event soon after,
 * because UserPromptSubmit fires before the model is even asked.
 *
 * One miss is not proof: `/compact` shows the busy line without a prompt.
 * Two turns in one Claude process with no http event at all are, and the
 * caller then puts the command hooks back. Pure logic; the clock is the
 * caller's.
 */

import type { AgentSignal } from "./agentActivity.ts";
import type { AgentEvent } from "./agentEvents.ts";

/** Claude's busy line this soon after Enter means that Enter started a turn. */
export const TURN_AFTER_ENTER_MS = 15_000;
/** How long after a turn is seen an http event may still arrive. */
export const HEARD_WITHIN_MS = 20_000;
/** Turns without an http event, in one pane, before Keel gives up on them. */
export const MISSES_TO_REVERT = 2;

interface PaneCheck {
  generation: number;
  /** An http event arrived from this shell generation: the hooks work here. */
  heard: boolean;
  enteredAt: number | null;
  turnAt: number | null;
  misses: number;
}

export class ClaudeHttpCheck {
  private active = false;
  private panes = new Map<string, PaneCheck>();

  /** True while this Keel has http hooks in Claude's settings. */
  get isActive(): boolean {
    return this.active;
  }

  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    // A fresh start: what was heard before the switch proves nothing now.
    for (const pane of this.panes.values()) {
      pane.heard = false;
      pane.enteredAt = null;
      pane.turnAt = null;
      pane.misses = 0;
    }
  }

  private pane(paneId: string, generation: number): PaneCheck {
    const known = this.panes.get(paneId);
    if (known && known.generation === generation) return known;
    const fresh: PaneCheck = { generation, heard: false, enteredAt: null, turnAt: null, misses: 0 };
    this.panes.set(paneId, fresh);
    return fresh;
  }

  /** Any agent event for a pane. Claude's mark the pane as one to watch. */
  event(paneId: string, generation: number, event: AgentEvent): void {
    if (event.agentId !== "claude") return;
    const pane = this.pane(paneId, generation);
    if (event.transport !== "http") return;
    pane.heard = true;
    pane.enteredAt = null;
    pane.turnAt = null;
  }

  /** Enter in a pane. Only a Claude pane that has not been heard cares. */
  submit(paneId: string, now: number): void {
    const pane = this.panes.get(paneId);
    if (this.active && pane && !pane.heard && pane.turnAt === null) pane.enteredAt = now;
  }

  /** What a pane's screen says, for Claude panes. */
  screen(paneId: string, generation: number, agentId: string, signal: AgentSignal, now: number): void {
    if (agentId !== "claude") return;
    const pane = this.pane(paneId, generation);
    if (!this.active || pane.heard || pane.turnAt !== null || pane.enteredAt === null) return;
    if (now - pane.enteredAt > TURN_AFTER_ENTER_MS) {
      pane.enteredAt = null;
      return;
    }
    if (signal === "busy") {
      pane.turnAt = now;
      pane.enteredAt = null;
    }
  }

  /** Keep reading this pane's screen: its turns are the evidence. */
  wantsScreen(paneId: string): boolean {
    const pane = this.panes.get(paneId);
    return this.active && pane !== undefined && !pane.heard;
  }

  /**
   * The pane that shows Claude's http hooks are not reaching Keel, or null.
   * Call it now and then; it counts a turn as missed once its time is up.
   */
  verdict(now: number): string | null {
    if (!this.active) return null;
    for (const [paneId, pane] of this.panes) {
      if (pane.heard || pane.turnAt === null || now - pane.turnAt < HEARD_WITHIN_MS) continue;
      pane.turnAt = null;
      pane.misses += 1;
      if (pane.misses >= MISSES_TO_REVERT) return paneId;
    }
    return null;
  }

  forget(paneId: string): void {
    this.panes.delete(paneId);
  }
}

/** The main window's, fed by the store and the pane events. */
export const claudeHttpCheck = new ClaudeHttpCheck();
