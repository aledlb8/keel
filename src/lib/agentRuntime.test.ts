import assert from "node:assert/strict";
import { it } from "node:test";
import { AgentRuntime } from "./agentRuntime.ts";
import type { AgentEvent, AgentEventKind } from "./agentEvents.ts";

function event(kind: AgentEventKind, sequence: number, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { agentId: "codex", sessionId: "chat", processId: "100:1000", turnId: "turn-a", kind, sequence, ...extra };
}

it("a late Stop or Interrupt for an earlier turn cannot end the current turn", () => {
  for (const stale of ["completed", "cancelled", "failed", "progress"] as const) {
    const runtime = new AgentRuntime();
    runtime.event(event("working", 1));
    runtime.event(event("working", 2, { turnId: "turn-b" }));
    assert.equal(runtime.event(event(stale, 3)), false);
    assert.equal(runtime.status("working", 100, false), "working");
    runtime.event(event("completed", 4, { turnId: "turn-b" }));
    assert.equal(runtime.status("working", 200, false), "done");
  }
});

it("rejected and malformed events cannot establish protocol authority", () => {
  for (const extra of [{ sequence: NaN }, { sequence: 0 }, { sequence: 1.5 },
    { sessionId: "bad id" }, { agentId: "unsupported" }]) {
    const runtime = new AgentRuntime();
    assert.equal(runtime.event(event("session", 1, extra)), false);
    assert.equal(runtime.usesProtocol, false);
  }
});

it("retired process events cannot reclaim ownership, even with newer delivery sequences", () => {
  const runtime = new AgentRuntime();
  runtime.event(event("working", 1));
  runtime.event(event("working", 2, { processId: "200:2000", sessionId: "new-chat" }));
  assert.equal(runtime.endProcess("100:1000"), false);
  assert.equal(runtime.observeProcess("codex", "100:1000"), false);
  assert.equal(runtime.event(event("session", 3)), false);
  assert.equal(runtime.status("idle", 0, false), "working");
});

it("protocol interruption uses fresh screen evidence without inventing completion", () => {
  const runtime = new AgentRuntime();
  runtime.event(event("working", 1));
  runtime.input("\x03", 0);
  assert.equal(runtime.needsScreen, true);
  assert.equal(runtime.status("working", 1, false), "working");
  assert.equal(runtime.status("working", 60_000, false), "working");
  runtime.output(10);
  runtime.screen("busy", 10, "tool winding down");
  assert.equal(runtime.status("working", 60_000, false), "working");
  runtime.output(60_100);
  runtime.screen("ready", 60_100, "prompt");
  assert.equal(runtime.status("working", 61_000, false), "working");
  assert.equal(runtime.status("working", 62_200, false), "idle");
  runtime.event(event("completed", 2));
  assert.equal(runtime.status("idle", 62_300, false), "idle");
  assert.equal(runtime.needsScreen, false);
});

it("pasting an escape or newline is not an interruption or a turn", () => {
  const runtime = new AgentRuntime();
  runtime.event(event("working", 1));
  runtime.input("\x1b[200~", 0);
  runtime.input("\r", 1);
  runtime.input("\x03", 2);
  runtime.input("\x1b[201~", 3);
  runtime.event(event("completed", 2));
  assert.equal(runtime.status("working", 5, false), "done");
});

it("a turn that stops on an error stays failed until it is seen or a new turn starts", () => {
  const runtime = new AgentRuntime();
  runtime.event(event("working", 1));
  runtime.event(event("failed", 2));
  assert.equal(runtime.stoppedOnError, true);
  assert.equal(runtime.status("working", 0, false), "failed");
  assert.equal(runtime.status("failed", 1, false), "failed");
  runtime.event(event("progress", 3));
  runtime.event(event("completed", 4));
  assert.equal(runtime.status("failed", 2, false), "failed");
  runtime.acknowledge();
  assert.equal(runtime.status("failed", 3, false), "idle");

  runtime.event(event("working", 5, { turnId: "turn-b" }));
  runtime.event(event("failed", 6, { turnId: "turn-b" }));
  runtime.event(event("working", 7, { turnId: "turn-c" }));
  assert.equal(runtime.stoppedOnError, false);
  assert.equal(runtime.status("failed", 4, false), "working");
});

it("a failure seen as it happens, or with no turn under way, marks nothing", () => {
  const watched = new AgentRuntime();
  watched.event(event("working", 1));
  watched.event(event("failed", 2));
  assert.equal(watched.status("working", 0, true), "idle");
  assert.equal(watched.status("idle", 1, false), "idle");

  const between = new AgentRuntime();
  between.event(event("session", 1));
  between.event(event("failed", 2));
  assert.equal(between.stoppedOnError, false);
  assert.equal(between.status("idle", 0, false), "idle");
});

it("an error reported after a local interrupt is a cancellation", () => {
  const runtime = new AgentRuntime();
  runtime.event(event("working", 1));
  runtime.input("\x1b", 0);
  runtime.event(event("failed", 2));
  assert.equal(runtime.stoppedOnError, false);
  assert.equal(runtime.status("working", 1, false), "idle");
});

it("every provider tolerates watcher-start arriving anywhere in a fast hook turn", () => {
  for (const agentId of ["claude", "codex", "grok", "opencode"]) {
    for (let position = 0; position <= 3; position++) {
      const runtime = new AgentRuntime();
      const trace = ["session", "working", "completed"] as const;
      for (let index = 0; index <= trace.length; index++) {
        if (index === position) runtime.observeProcess(agentId, "100:1000");
        if (index < trace.length) runtime.event(event(trace[index]!, index + 1, { agentId }));
      }
      assert.equal(runtime.status("idle", 0, false), "done", `${agentId}, watcher at ${position}`);
      assert.equal(runtime.status("idle", 1, false), "idle");
    }
  }
});

it("remembers how the last turn ended, even when it was watched", () => {
  const runtime = new AgentRuntime();
  assert.equal(runtime.lastTurn, null);
  runtime.event(event("working", 1));
  assert.equal(runtime.lastTurn, null, "nothing has ended while it runs");
  runtime.event(event("completed", 2));
  assert.equal(runtime.status("working", 0, true), "idle", "watched, so no done");
  assert.equal(runtime.lastTurn, "done");

  runtime.event(event("working", 3, { turnId: "turn-b" }));
  runtime.input("\x03", 10);
  runtime.event(event("completed", 4, { turnId: "turn-b" }));
  assert.equal(runtime.lastTurn, "cancelled", "an interrupted turn is not done");

  runtime.event(event("working", 5, { turnId: "turn-c" }));
  runtime.event(event("failed", 6, { turnId: "turn-c" }));
  assert.equal(runtime.lastTurn, "failed");
});

it("reads the last turn's end off the screen for agents without hooks", () => {
  const runtime = new AgentRuntime();
  runtime.screen("ready", 0, "prompt");
  runtime.input("go", 10);
  runtime.input("\r", 20);
  runtime.output(30);
  runtime.screen("busy", 40, "spinner");
  assert.equal(runtime.status("idle", 50, true), "working");
  runtime.output(100);
  runtime.screen("ready", 100, "prompt again");
  assert.equal(runtime.status("working", 5_000, true), "idle");
  assert.equal(runtime.lastTurn, "done");
  runtime.input("\r", 6_000);
  assert.equal(runtime.lastTurn, null, "a new turn has started");
});

it("an answered permission is working again, without waiting for the tool to finish", () => {
  for (const key of ["\r", "1", "y", "22"]) {
    const runtime = new AgentRuntime();
    runtime.event(event("working", 1, { agentId: "claude" }));
    runtime.event(event("waiting", 2, { agentId: "claude" }));
    assert.equal(runtime.status("working", 0, false), "waiting");
    runtime.input(key, 10);
    assert.equal(runtime.status("waiting", 20, false), "working", JSON.stringify(key));
    // A long approved build: its tool prints, nothing settles it.
    runtime.output(1_000);
    runtime.screen("busy", 1_000, "esc to interrupt");
    assert.equal(runtime.status("working", 180_000, false), "working");
    // The hooks pick it up again once the tool ends, and finish it.
    runtime.event(event("progress", 3, { agentId: "claude" }));
    assert.equal(runtime.needsScreen, false);
    runtime.event(event("completed", 4, { agentId: "claude" }));
    assert.equal(runtime.status("working", 180_100, false), "done");
  }
});

it("a later hook can put an answered wait back, and a refusal that ends the turn settles", () => {
  const asked = new AgentRuntime();
  asked.event(event("working", 1));
  asked.event(event("waiting", 2));
  asked.input("1", 10);
  asked.event(event("waiting", 3));
  assert.equal(asked.status("working", 20, false), "waiting", "a second question");

  // Turned down by number: Claude goes back to its prompt and sends nothing.
  const refused = new AgentRuntime();
  refused.event(event("working", 1));
  refused.event(event("waiting", 2));
  refused.input("3", 10);
  refused.output(100);
  refused.screen("ready", 100, "prompt");
  assert.equal(refused.status("working", 1_000, false), "working");
  assert.equal(refused.status("working", 2_200, false), "idle");
  assert.equal(refused.lastTurn, "cancelled", "never announced as done");
});

it("other keys at a waiting prompt, or a pasted answer, do not end the wait; Esc still interrupts", () => {
  const runtime = new AgentRuntime();
  runtime.event(event("working", 1));
  runtime.event(event("waiting", 2));
  for (const data of ["\x1b[A", "\x1b[I", "\x1b[200~1\r\x1b[201~", "\t"]) runtime.input(data, 10);
  assert.equal(runtime.status("waiting", 20, false), "waiting");
  runtime.input("\x1b", 30);
  runtime.event(event("completed", 3));
  assert.equal(runtime.lastTurn, "cancelled");
  // Keys at a prompt that is not waiting start nothing (typing only
  // acknowledges the finish, as it always has).
  const idle = new AgentRuntime();
  idle.event(event("working", 1));
  idle.event(event("completed", 2));
  idle.input("y", 10);
  assert.equal(idle.status("idle", 20, false), "idle");
  assert.equal(idle.lastTurn, "done");
  assert.equal(idle.needsScreen, false);
});
