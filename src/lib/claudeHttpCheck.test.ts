import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ClaudeHttpCheck,
  HEARD_WITHIN_MS,
  TURN_AFTER_ENTER_MS,
} from "./claudeHttpCheck.ts";
import type { AgentEvent } from "./agentEvents.ts";

const PANE = "pane-1";

function event(kind: AgentEvent["kind"], transport?: "http"): AgentEvent {
  return {
    agentId: "claude",
    sessionId: kind === "connected" ? "" : "chat-1",
    kind,
    sequence: 1,
    ...(transport ? { transport } : {}),
  };
}

/** A Claude pane in a Keel whose http hooks are on, as it starts. */
function started(): ClaudeHttpCheck {
  const check = new ClaudeHttpCheck();
  check.setActive(true);
  check.event(PANE, 1, event("connected"));
  // SessionStart still comes through the helper.
  check.event(PANE, 1, event("session"));
  return check;
}

/** Enter, then Claude's busy line; returns when the turn was seen. */
function turn(check: ClaudeHttpCheck, at: number): number {
  check.submit(PANE, at);
  check.screen(PANE, 1, "claude", "unknown", at + 100);
  check.screen(PANE, 1, "claude", "busy", at + 800);
  return at + 800;
}

describe("Claude http hook check", () => {
  it("reads a Claude pane's screen until an http event arrives", () => {
    const check = started();
    assert.equal(check.wantsScreen(PANE), true);
    check.event(PANE, 1, event("working", "http"));
    assert.equal(check.wantsScreen(PANE), false);
    assert.equal(check.wantsScreen("never-seen"), false);
  });

  it("is satisfied by an http event within the window", () => {
    const check = started();
    const seen = turn(check, 1_000);
    check.event(PANE, 1, event("working", "http"));
    assert.equal(check.verdict(seen + HEARD_WITHIN_MS * 10), null);
    // Later turns in a pane already heard prove nothing either way.
    turn(check, 100_000);
    turn(check, 200_000);
    assert.equal(check.verdict(400_000), null);
  });

  it("gives up after two visible turns with no http event", () => {
    const check = started();
    const first = turn(check, 1_000);
    assert.equal(check.verdict(first + HEARD_WITHIN_MS - 1), null);
    // One silent turn could be /compact: not yet.
    assert.equal(check.verdict(first + HEARD_WITHIN_MS), null);
    const second = turn(check, 60_000);
    assert.equal(check.verdict(second + HEARD_WITHIN_MS - 1), null);
    assert.equal(check.verdict(second + HEARD_WITHIN_MS), PANE);
  });

  it("does not count an Enter that started nothing, or helper events", () => {
    const check = started();
    // Enter with no busy line: an empty prompt, a menu, a shell command.
    check.submit(PANE, 1_000);
    check.screen(PANE, 1, "claude", "ready", 2_000);
    check.screen(PANE, 1, "claude", "busy", 1_000 + TURN_AFTER_ENTER_MS + 1);
    // Helper events (no transport) are not http events.
    check.event(PANE, 1, event("progress"));
    check.event(PANE, 1, event("completed"));
    assert.equal(check.verdict(1_000_000), null);
    assert.equal(check.wantsScreen(PANE), true);
  });

  it("ignores busy screens that came without a local Enter", () => {
    const check = started();
    // A restored conversation or a startup spinner.
    check.screen(PANE, 1, "claude", "busy", 500);
    check.screen(PANE, 1, "claude", "busy", 5_000);
    assert.equal(check.verdict(1_000_000), null);
  });

  it("does nothing while the switch is off, and starts over when it comes on", () => {
    const check = new ClaudeHttpCheck();
    check.event(PANE, 1, event("connected"));
    turn(check, 1_000);
    turn(check, 60_000);
    assert.equal(check.verdict(1_000_000), null);
    assert.equal(check.wantsScreen(PANE), false);
    check.event(PANE, 1, event("working", "http"));
    check.setActive(true);
    // What was heard before the switch does not count.
    assert.equal(check.wantsScreen(PANE), true);
  });

  it("forgets a pane's evidence when its shell restarts", () => {
    const check = started();
    turn(check, 1_000);
    assert.equal(check.verdict(1_000 + HEARD_WITHIN_MS + 800), null);
    // A new generation: one miss so far in the old one does not carry over.
    check.event(PANE, 2, event("connected"));
    const second = turn2(check, 60_000);
    assert.equal(check.verdict(second + HEARD_WITHIN_MS), null);
  });

  it("only watches Claude", () => {
    const check = new ClaudeHttpCheck();
    check.setActive(true);
    check.event(PANE, 1, { ...event("session"), agentId: "codex" });
    check.screen(PANE, 1, "codex", "busy", 1_000);
    assert.equal(check.wantsScreen(PANE), false);
  });
});

function turn2(check: ClaudeHttpCheck, at: number): number {
  check.submit(PANE, at);
  check.screen(PANE, 2, "claude", "busy", at + 800);
  return at + 800;
}
