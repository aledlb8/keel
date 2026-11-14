/**
 * "When this finishes, send…": a pane's queue of follow-up messages.
 *
 * A message waits until the agent's turn ends as **done**, then it is typed
 * and submitted; the next waits for the turn that one starts. Anything else
 * holds the queue rather than send into it:
 *
 *  - The turn **failed** or was **cancelled**. Something went wrong, or you
 *    stopped it on purpose; what you queued was written for the turn going
 *    well. Held until you resume it or send one by hand.
 *  - The agent **asked a question**. Typing into the question would answer
 *    it. Held while the question is open; once you answer and the turn
 *    carries on, the hold lifts, and a turn that then finishes sends as usual.
 *  - Keel **could not tell** how the turn ended — an agent it reads only from
 *    the screen, or a message that never started a turn. Held, because "it
 *    went quiet" is not "it finished".
 *  - **You were typing** in its prompt and have not sent it. The message would
 *    be pasted after your words and sent with them. Held until you send or
 *    clear what you wrote, or say to go ahead.
 *
 * Every message remembers which process of which agent it was queued for (see
 * `agentOwner` in the store). If that agent exits or restarts, its messages
 * were meant for a conversation that has ended, so they are dropped, not
 * sent into the next one. The queue lives in memory only: a restart of Keel
 * must never fire a message into a conversation hours later.
 *
 * Pure: the store decides what the pane looks like, this decides what that
 * means, and the caller does the typing.
 */

import type { PaneStatus } from "./types.ts";

/** How a turn ended, as far as anything can tell. */
export type TurnEnd = "done" | "cancelled" | "failed" | "unknown";

export type HoldReason = "failed" | "cancelled" | "waiting" | "unclear" | "typing";

export interface FollowUp {
  id: string;
  text: string;
  /** The agent process it was queued for. */
  owner: string;
}

export interface FollowUpQueue {
  items: FollowUp[];
  hold: HoldReason | null;
  /** The message typed last, until the turn it started ends. */
  inFlight: { id: string; at: number; started: boolean } | null;
}

/** A queue as every window shows it: the messages, and whether it is held. */
export interface FollowUpView {
  items: { id: string; text: string }[];
  hold: HoldReason | null;
}

export function viewOf(queue: FollowUpQueue): FollowUpView {
  return {
    items: queue.items.map(({ id, text }) => ({ id, text })),
    hold: queue.hold,
  };
}

/** What the queue sees of its pane each time it looks. */
export interface PaneLook {
  /** The agent process running in the pane, or null when none is. */
  owner: string | null;
  status: PaneStatus;
  /** How the agent's last turn ended, when anything can tell; null while one runs. */
  ended: TurnEnd | null;
  /**
   * You have typed into its prompt and not sent it (`ComposerDraft`): when
   * that draft was begun, or null. Absent is none.
   */
  draft?: number | null;
}

export type DropReason = "exited" | "restarted" | "closed";

export interface Step {
  queue: FollowUpQueue;
  /** Messages that can no longer go anywhere, and why. */
  dropped: { items: FollowUp[]; why: DropReason } | null;
  /** The message to type now, if the pane is ready for it. */
  send: FollowUp | null;
}

/**
 * A message that has not started a turn this long after it was typed did not
 * take — typed into a menu, say — or its turn came and went between looks.
 */
export const START_GRACE_MS = 20_000;

export function emptyQueue(): FollowUpQueue {
  return { items: [], hold: null, inFlight: null };
}

export function isBusy(status: PaneStatus): boolean {
  return status === "working" || status === "waiting";
}

export function hasWork(queue: FollowUpQueue): boolean {
  return queue.items.length > 0 || queue.inFlight !== null;
}

export function enqueue(queue: FollowUpQueue, item: FollowUp): FollowUpQueue {
  return { ...queue, items: [...queue.items, item] };
}

/** Every message, for a pane that has gone. */
export function dropAll(queue: FollowUpQueue, why: DropReason): Step {
  return {
    queue: emptyQueue(),
    dropped: queue.items.length ? { items: queue.items, why } : null,
    send: null,
  };
}

/** Did a turn just end, going from `before` to `now`? */
export function turnEnded(before: PaneStatus, now: PaneStatus): boolean {
  if (isBusy(before) && !isBusy(now)) return true;
  // A turn short enough to start and end between two looks still leaves its mark.
  return (before !== "done" && now === "done") || (before !== "failed" && now === "failed");
}

/**
 * Look at the pane again. `previous` is what it looked like last time (null
 * the first time, when no edge can be seen yet).
 */
export function step(
  queue: FollowUpQueue,
  previous: PaneLook | null,
  look: PaneLook,
  now: number,
): Step {
  if (look.owner === null) return dropAll(queue, "exited");

  let { items, hold, inFlight } = queue;
  let dropped: Step["dropped"] = null;
  const stale = items.filter((item) => item.owner !== look.owner);
  if (stale.length) {
    items = items.filter((item) => item.owner === look.owner);
    dropped = { items: stale, why: "restarted" };
  }
  if (previous && previous.owner !== look.owner) {
    // Whatever was typed went to a process that is gone.
    inFlight = null;
    hold = null;
  }

  if (inFlight && isBusy(look.status) && !inFlight.started) {
    inFlight = { ...inFlight, started: true };
  }

  if (previous && previous.owner === look.owner && turnEnded(previous.status, look.status)) {
    inFlight = null;
    const ended: TurnEnd =
      look.status === "done" ? "done" : look.status === "failed" ? "failed" : (look.ended ?? "unknown");
    if (ended === "done") {
      if (hold === "waiting") hold = null;
    } else if (ended === "failed" || ended === "cancelled") {
      hold = ended;
    } else if (hold === null && items.length > 0) {
      hold = "unclear";
    }
  }

  if (look.status === "waiting" && hold === null && (items.length > 0 || inFlight)) {
    hold = "waiting";
  } else if (hold === "waiting" && look.status === "working") {
    // Answered; the turn carries on.
    hold = null;
  }

  if (inFlight && !inFlight.started && !isBusy(look.status) && now - inFlight.at > START_GRACE_MS) {
    inFlight = null;
    if (hold === null && items.length > 0) hold = "unclear";
  }

  const typing = look.draft !== undefined && look.draft !== null;
  if (typing && hold === null && inFlight === null && items.length > 0 && !isBusy(look.status)) {
    // The next message would go now, after your words, and be sent with them.
    hold = "typing";
  } else if (hold === "typing" && !typing) {
    // Sent or cleared: the prompt is the queue's again.
    hold = null;
  }

  const next: FollowUpQueue =
    items === queue.items && hold === queue.hold && inFlight === queue.inFlight
      ? queue
      : { items, hold, inFlight };
  const head = items[0];
  const send =
    head && hold === null && inFlight === null && !isBusy(look.status) ? head : null;
  return { queue: next, dropped, send };
}

/** `id` was typed and submitted: it is the one in flight now. */
export function markSent(queue: FollowUpQueue, id: string, now: number, busy: boolean): FollowUpQueue {
  return {
    items: queue.items.filter((item) => item.id !== id),
    hold: null,
    // Typed into a turn already running, it is that turn's end that counts.
    inFlight: { id, at: now, started: busy },
  };
}

export function editItem(queue: FollowUpQueue, id: string, text: string): FollowUpQueue {
  const trimmed = text.trim();
  if (!trimmed) return removeItem(queue, id);
  return {
    ...queue,
    items: queue.items.map((item) => (item.id === id ? { ...item, text: trimmed } : item)),
  };
}

export function moveItem(queue: FollowUpQueue, id: string, delta: -1 | 1): FollowUpQueue {
  const from = queue.items.findIndex((item) => item.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= queue.items.length) return queue;
  const items = [...queue.items];
  [items[from], items[to]] = [items[to]!, items[from]!];
  return { ...queue, items };
}

export function removeItem(queue: FollowUpQueue, id: string): FollowUpQueue {
  if (!queue.items.some((item) => item.id === id)) return queue;
  return { ...queue, items: queue.items.filter((item) => item.id !== id) };
}

/** Let a held queue go on: the next message goes once the pane is at rest. */
export function resume(queue: FollowUpQueue): FollowUpQueue {
  return queue.hold === null ? queue : { ...queue, hold: null };
}

/** What a header chip says about a queue: "2 queued", "1 queued — held". */
export function queueLabel(queue: { items: unknown[]; hold: HoldReason | null }): string | null {
  const count = queue.items.length;
  if (count === 0) return null;
  return queue.hold ? `${count} queued — held` : `${count} queued`;
}

/** Why a queue is held, in a sentence. */
export function holdReason(hold: HoldReason, agent: string): string {
  switch (hold) {
    case "failed":
      return `Held: ${agent}'s last turn stopped on an error.`;
    case "cancelled":
      return `Held: ${agent}'s last turn was stopped before it finished.`;
    case "waiting":
      return `Held while ${agent} waits for your answer.`;
    case "unclear":
      return `Held: Keel couldn't tell whether ${agent}'s last turn finished.`;
    case "typing":
      return `Held: you were typing in ${agent}'s prompt. It goes once you send or clear that.`;
  }
}

/** What happened to dropped messages, in a sentence for a toast. */
export function dropDescription(count: number, why: DropReason, agent: string): string {
  const what = count === 1 ? "The message was" : "They were";
  switch (why) {
    case "closed":
      return `${what} for a pane that was closed.`;
    case "exited":
      return `${agent} exited before ${count === 1 ? "it" : "they"} could be sent.`;
    case "restarted":
      return `${agent} restarted, so ${count === 1 ? "it was" : "they were"} meant for a conversation that has ended.`;
  }
}
