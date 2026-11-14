/**
 * Which panes Rust follows for the activity trail, and where what it reads
 * lands.
 *
 * A pane is followed while its agent runs, its conversation is linked, and
 * its CLI keeps a file Rust can read as it grows — Claude Code, Codex, Grok.
 * opencode hands its conversation over only by being run, so its panes are
 * never followed. Rust is told the whole set whenever it changes, and its
 * updates go into `state.trail`, which screens and the board get through the
 * mirror like everything else. An update for a conversation the pane has
 * since left is dropped.
 */

import { listen } from "@tauri-apps/api/event";

import { trailFollow, type FollowSpec } from "./backend.ts";
import { isSessionId } from "./launch.ts";
import { awakeProjects } from "./parking.ts";
import type { PaneTrail } from "./trail.ts";
import type { Project } from "./types.ts";
import { useKeel } from "../state/store.ts";

/** CLIs whose conversation files Rust can follow. */
export const TRAIL_AGENTS: readonly string[] = ["claude", "codex", "grok"];

/**
 * Every pane that should have a trail right now. A parked project's are left
 * out: nothing runs there to follow, and Rust follows a bounded number of
 * files in this order, so parked panes ahead in the list (older projects,
 * the ones parked for being unused) would crowd out awake ones.
 */
export function followSpecs(
  projects: Project[],
  exited: Record<string, true>,
  closing: Record<string, true>,
): FollowSpec[] {
  const specs: FollowSpec[] = [];
  for (const project of awakeProjects(projects)) {
    for (const deck of project.decks) {
      for (const pane of Object.values(deck.panes)) {
        if (
          pane.editor ||
          !pane.agentId ||
          !TRAIL_AGENTS.includes(pane.agentId) ||
          !pane.resumeAgent ||
          !pane.sessionReady ||
          !pane.sessionId ||
          !isSessionId(pane.sessionId) ||
          pane.id in exited ||
          pane.id in closing
        ) {
          continue;
        }
        specs.push({
          paneId: pane.id,
          agentId: pane.agentId,
          accountId: pane.accountId,
          sessionId: pane.sessionId,
          cwd: pane.cwd ?? project.path,
          root: project.path,
        });
      }
    }
  }
  return specs;
}

interface TrailUpdate {
  id: string;
  sessionId: string;
  trail: Omit<PaneTrail, "sessionId">;
}

/** Returns the teardown. Call once, in the main window. */
export function startTrail(): () => void {
  let sent = "";
  /** Pane → the conversation it is followed for. */
  let following = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const reconcile = () => {
    timer = undefined;
    const state = useKeel.getState();
    const specs = followSpecs(state.projects, state.exited, state.closing);
    const key = JSON.stringify(specs);
    if (key === sent) return;
    sent = key;
    following = new Map(specs.map((spec) => [spec.paneId, spec.sessionId]));
    // A pane that stopped being followed, or moved to another conversation,
    // drops what it showed: no trail reads as no trail, not a stale one.
    for (const [paneId, trail] of Object.entries(state.trail)) {
      if (following.get(paneId) !== trail.sessionId) state.noteTrail(paneId, null);
    }
    void trailFollow(specs).catch(() => {});
  };

  const unsubscribe = useKeel.subscribe(() => {
    timer ??= setTimeout(reconcile, 0);
  });
  reconcile();

  const updates = listen<TrailUpdate>("trail:update", (event) => {
    const { id, sessionId, trail } = event.payload;
    if (following.get(id) !== sessionId) return;
    useKeel.getState().noteTrail(id, { ...trail, sessionId });
  });

  return () => {
    unsubscribe();
    clearTimeout(timer);
    void updates.then((stop) => stop());
    void trailFollow([]).catch(() => {});
  };
}
