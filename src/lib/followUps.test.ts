import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  dropAll,
  dropDescription,
  editItem,
  emptyQueue,
  enqueue,
  holdReason,
  markSent,
  moveItem,
  queueLabel,
  removeItem,
  resume,
  START_GRACE_MS,
  step,
  turnEnded,
  type FollowUpQueue,
  type PaneLook,
} from "./followUps.ts";
import type { PaneStatus } from "./types.ts";

const OWNER = "1:7:0:claude";

function look(status: PaneStatus, ended: PaneLook["ended"] = null, owner: string | null = OWNER): PaneLook {
  return { owner, status, ended };
}

function queued(...texts: string[]): FollowUpQueue {
  return texts.reduce(
    (queue, text, index) => enqueue(queue, { id: `m${index + 1}`, text, owner: OWNER }),
    emptyQueue(),
  );
}

/** Walk a queue through a run of looks, sending whatever it asks to send. */
function run(queue: FollowUpQueue, looks: PaneLook[], start = 0) {
  let previous: PaneLook | null = null;
  const sent: string[] = [];
  const dropped: string[] = [];
  let at = start;
  for (const next of looks) {
    at += 1000;
    const result = step(queue, previous, next, at);
    queue = result.queue;
    if (result.dropped) dropped.push(...result.dropped.items.map((item) => `${item.id}:${result.dropped!.why}`));
    if (result.send) {
      sent.push(result.send.id);
      queue = markSent(queue, result.send.id, at, next.status === "working" || next.status === "waiting");
    }
    previous = next;
  }
  return { queue, sent, dropped };
}

describe("turnEnded", () => {
  it("sees a turn end, however short", () => {
    assert.equal(turnEnded("working", "idle"), true);
    assert.equal(turnEnded("waiting", "done"), true);
    assert.equal(turnEnded("idle", "done"), true);
    assert.equal(turnEnded("idle", "failed"), true);
    assert.equal(turnEnded("done", "idle"), false, "looking at a finished pane is not a turn");
    assert.equal(turnEnded("idle", "working"), false);
    assert.equal(turnEnded("working", "waiting"), false);
  });
});

describe("step", () => {
  it("sends at once to a pane at rest", () => {
    const result = step(queued("next"), null, look("idle"), 0);
    assert.equal(result.send?.text, "next");
    assert.equal(step(queued("next"), null, look("done"), 0).send?.text, "next");
  });

  it("waits for a working pane, then sends one message per turn, in order", () => {
    const { sent, queue } = run(queued("first", "second"), [
      look("working"),
      look("working"),
      look("done", "done"), // first goes
      look("working"),
      look("idle", "done"), // second goes, ended done while watched
      look("working"),
    ]);
    assert.deepEqual(sent, ["m1", "m2"]);
    assert.equal(queue.items.length, 0);
    assert.equal(queue.inFlight?.id, "m2");
  });

  it("does not send the next message before the one in flight has finished", () => {
    const { sent } = run(queued("first", "second"), [look("idle"), look("idle"), look("idle")]);
    assert.deepEqual(sent, ["m1"]);
  });

  it("holds after a failed or cancelled turn, and resumes only when told", () => {
    for (const [status, ended, hold] of [
      ["failed", "failed", "failed"],
      ["idle", "cancelled", "cancelled"],
    ] as const) {
      const { queue, sent } = run(queued("next"), [look("working"), look(status, ended), look("idle")]);
      assert.deepEqual(sent, []);
      assert.equal(queue.hold, hold);
      const again = step(resume(queue), look("idle"), look("idle"), 10_000);
      assert.equal(again.send?.id, "m1");
    }
  });

  it("holds while the agent asks something, and goes on once it is answered and done", () => {
    const asked = run(queued("next"), [look("working"), look("waiting")]);
    assert.equal(asked.queue.hold, "waiting");
    assert.deepEqual(asked.sent, []);

    const answered = run(queued("next"), [
      look("working"),
      look("waiting"),
      look("working"),
      look("done", "done"),
    ]);
    assert.deepEqual(answered.sent, ["m1"]);

    const straightToDone = run(queued("next"), [look("waiting"), look("done", "done")]);
    assert.deepEqual(straightToDone.sent, ["m1"]);
  });

  it("holds when a question is answered by stopping the turn", () => {
    const { queue, sent } = run(queued("next"), [look("waiting"), look("idle", "cancelled")]);
    assert.deepEqual(sent, []);
    assert.equal(queue.hold, "cancelled");
  });

  it("holds when it cannot tell how a turn ended", () => {
    const { queue, sent } = run(queued("next"), [look("working"), look("idle", "unknown")]);
    assert.deepEqual(sent, []);
    assert.equal(queue.hold, "unclear");
  });

  it("holds when a sent message never starts a turn", () => {
    let queue = markSent(queued("a", "b"), "m1", 0, false);
    let result = step(queue, look("idle"), look("idle"), START_GRACE_MS - 1);
    assert.equal(result.send, null, "still in flight");
    queue = result.queue;
    result = step(queue, look("idle"), look("idle"), START_GRACE_MS + 1);
    assert.equal(result.queue.inFlight, null);
    assert.equal(result.queue.hold, "unclear");
    assert.equal(result.send, null);
  });

  it("drops everything when the agent exits", () => {
    const result = step(queued("a", "b"), look("working"), look("idle", null, null), 0);
    assert.deepEqual(result.dropped?.items.map((item) => item.id), ["m1", "m2"]);
    assert.equal(result.dropped?.why, "exited");
    assert.equal(result.queue.items.length, 0);
    assert.equal(result.send, null);
  });

  it("drops messages queued for an agent process that is no longer the one running", () => {
    const result = step(queued("old"), look("working"), look("idle", null, "2:9:0:claude"), 0);
    assert.equal(result.dropped?.why, "restarted");
    assert.deepEqual(result.dropped?.items.map((item) => item.text), ["old"]);
    assert.equal(result.send, null, "nothing goes to the new conversation");
  });

  it("holds rather than paste after what you are typing, and goes on once you send it", () => {
    const typing = (status: PaneStatus, ended: PaneLook["ended"] = null): PaneLook =>
      ({ ...look(status, ended), draft: 4_000 });
    // Done, but you have started writing the next thing yourself.
    const { queue, sent } = run(queued("a"), [look("working"), typing("done")]);
    assert.deepEqual(sent, []);
    assert.equal(queue.hold, "typing");
    // You send it: your turn runs, then the queue's message goes after it.
    const after = run(queue, [typing("done"), look("working"), look("done")]);
    assert.deepEqual(after.sent, ["m1"]);
  });

  it("does not hold for typing while the turn is still running, or with nothing queued", () => {
    const typing = (status: PaneStatus): PaneLook => ({ ...look(status), draft: 1 });
    assert.equal(step(queued("a"), null, typing("working"), 0).queue.hold, null);
    assert.equal(step(emptyQueue(), null, typing("idle"), 0).queue.hold, null);
    // Cleared, not sent: the hold lifts and the message goes.
    const held: FollowUpQueue = { ...queued("a"), hold: "typing" };
    const result = step(held, typing("idle"), look("idle"), 0);
    assert.equal(result.queue.hold, null);
    assert.equal(result.send?.id, "m1");
  });

  it("keeps messages for the new process when the owner changes after them", () => {
    const fresh = enqueue(emptyQueue(), { id: "n", text: "new", owner: "2:9:0:claude" });
    const result = step(fresh, look("idle", null, OWNER), look("idle", null, "2:9:0:claude"), 0);
    assert.equal(result.dropped, null);
    assert.equal(result.send?.id, "n");
  });
});

describe("dropAll", () => {
  it("empties the queue and says what went", () => {
    const result = dropAll(queued("a"), "closed");
    assert.equal(result.queue.items.length, 0);
    assert.deepEqual(result.dropped, { items: [{ id: "m1", text: "a", owner: OWNER }], why: "closed" });
    assert.equal(dropAll(emptyQueue(), "closed").dropped, null);
  });
});

describe("editing the queue", () => {
  it("edits, reorders and cancels", () => {
    let queue = queued("a", "b", "c");
    queue = editItem(queue, "m2", "  B  ");
    assert.equal(queue.items[1]?.text, "B");
    queue = moveItem(queue, "m3", -1);
    assert.deepEqual(queue.items.map((item) => item.id), ["m1", "m3", "m2"]);
    assert.equal(moveItem(queue, "m1", -1), queue, "the first cannot move up");
    queue = removeItem(queue, "m1");
    assert.deepEqual(queue.items.map((item) => item.id), ["m3", "m2"]);
    queue = editItem(queue, "m3", "   ");
    assert.deepEqual(queue.items.map((item) => item.id), ["m2"], "an emptied message is cancelled");
  });

  it("clears a hold when one is sent by hand", () => {
    const held: FollowUpQueue = { ...queued("a", "b"), hold: "failed" };
    const queue = markSent(held, "m2", 5, true);
    assert.equal(queue.hold, null);
    assert.deepEqual(queue.items.map((item) => item.id), ["m1"]);
    assert.deepEqual(queue.inFlight, { id: "m2", at: 5, started: true });
  });
});

describe("words", () => {
  it("labels the chip and explains holds and drops", () => {
    assert.equal(queueLabel({ items: [], hold: null }), null);
    assert.equal(queueLabel({ items: [1], hold: null }), "1 queued");
    assert.equal(queueLabel({ items: [1, 2], hold: "failed" }), "2 queued — held");
    assert.equal(holdReason("waiting", "Codex"), "Held while Codex waits for your answer.");
    assert.equal(
      holdReason("typing", "Codex"),
      "Held: you were typing in Codex's prompt. It goes once you send or clear that.",
    );
    assert.equal(dropDescription(2, "exited", "Codex"), "Codex exited before they could be sent.");
  });
});
