/**
 * "Hear from Claude Code without starting a process": Claude posts each
 * event to Keel itself (an http hook) instead of running Keel's helper
 * through Git Bash for every tool call. The setting lives in the backend
 * (`claude_http.rs`), because it changes Claude's settings.json and must
 * survive in step with it; this file asks for it, switches it, and runs the
 * check that switches it back when Claude's events stop arriving.
 */

import { toast } from "sonner";

import { invoke } from "./invoke.ts";
import { claudeHttpCheck } from "./claudeHttpCheck.ts";

export interface ClaudeHooksStatus {
  /** The saved preference. */
  enabled: boolean;
  /** This Keel has http hooks in Claude's settings now. */
  active: boolean;
  /** Why it cannot be turned on here, in plain words. */
  problem: string | null;
  /** The oldest Claude Code found. */
  version: string | null;
  minVersion: string;
}

export function claudeHooksStatus(): Promise<ClaudeHooksStatus> {
  return invoke<ClaudeHooksStatus>("claude_hooks_status");
}

/** Rejects with the reason when it cannot be turned on. */
export async function setClaudeHooks(enabled: boolean): Promise<ClaudeHooksStatus> {
  const status = await invoke<ClaudeHooksStatus>("claude_hooks_set", { enabled });
  claudeHttpCheck.setActive(status.active);
  return status;
}

/** How often the check looks for turns whose time is up. */
const VERDICT_EVERY_MS = 5_000;

/** Returns the teardown. Call once, in the main window. */
export function startClaudeHttpCheck(): () => void {
  let alive = true;
  let reverting = false;
  void claudeHooksStatus()
    .then((status) => {
      if (alive) claudeHttpCheck.setActive(status.active);
    })
    .catch(() => {});
  const timer = window.setInterval(() => {
    if (reverting || claudeHttpCheck.verdict(performance.now()) === null) return;
    reverting = true;
    claudeHttpCheck.setActive(false);
    void setClaudeHooks(false)
      .then(() => {
        toast("Keel went back to its helper for Claude Code", {
          description:
            "A Claude pane ran turns without its events reaching Keel, so Keel turned off " +
            "Hear from Claude Code without starting a process. You can turn it on again in Preferences.",
          duration: 20_000,
        });
      })
      .catch((error: unknown) => {
        toast.error("Couldn't switch Claude Code back to Keel's helper", {
          description: String(error),
        });
      })
      .finally(() => {
        reverting = false;
      });
  }, VERDICT_EVERY_MS);
  return () => {
    alive = false;
    window.clearInterval(timer);
  };
}
