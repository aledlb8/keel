/**
 * The follow-up queues, from the main window's side.
 *
 * `lib/followUps.ts` decides what each pane's look means; this keeps the
 * queues, looks at their panes whenever the store changes, and does the
 * typing. Only the main window keeps queues — it is the one that hears every
 * pane's turns — and a screen asks it to (`runsInMain`). What headers show is
 * copied into the store's `followUps`, which reaches screens like the rest of
 * the state.
 *
 * Nothing here is saved. A queue that outlived a restart could fire into a
 * conversation hours after you had moved on.
 */

import { toast } from "sonner";

import { terminalQuiet, terminalType } from "@/components/TerminalSurface";
import {
  dropAll,
  dropDescription,
  editItem,
  emptyQueue,
  enqueue,
  hasWork,
  isBusy,
  markSent,
  moveItem,
  removeItem,
  resume,
  step,
  viewOf,
  type FollowUp,
  type FollowUpQueue,
  type FollowUpView,
  type PaneLook,
  type Step,
} from "@/lib/followUps";
import { askMain, inScreen, runsInMain } from "@/lib/mirror";
import {
  agentOwner,
  deckOfPane,
  draftSince,
  forgetDraft,
  lastTurnEnd,
  useKeel,
} from "@/state/store";

/**
 * How still a pane's screen must be before a queued message goes in: long
 * enough for the hook that ended the turn to finish and the agent to draw its
 * prompt, so the message lands in the composer and not in a repaint.
 */
const SETTLE = { quietMs: 800, maxMs: 6_000 };

/** While anything is queued, look again this often even if nothing changed. */
const LOOK_EVERY_MS = 1_000;

const queues = new Map<string, FollowUpQueue>();
const looks = new Map<string, PaneLook>();
/** What each pane was called and ran, for a toast after it has gone. */
const names = new Map<string, { title: string; agent: string }>();
const delivering = new Set<string>();
let counter = 0;
let ticking = false;
let timer: ReturnType<typeof setInterval> | undefined;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function paneOf(paneId: string) {
  const state = useKeel.getState();
  for (const project of state.projects) {
    const pane = deckOfPane(project, paneId)?.panes[paneId];
    if (pane) return pane;
  }
  return null;
}

function noteName(paneId: string) {
  const pane = paneOf(paneId);
  if (!pane?.agentId || !pane.resumeAgent) return;
  const agent = useKeel.getState().agents.find((item) => item.id === pane.agentId);
  names.set(paneId, { title: pane.title, agent: agent?.name ?? pane.agentId });
}

function lookAt(paneId: string): PaneLook | null {
  if (!paneOf(paneId)) return null;
  return {
    owner: agentOwner(paneId),
    status: useKeel.getState().status[paneId] ?? "idle",
    ended: lastTurnEnd(paneId),
    draft: draftSince(paneId),
  };
}

function preview(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

function announceDrop(paneId: string, dropped: NonNullable<Step["dropped"]>) {
  const name = names.get(paneId) ?? { title: "a pane", agent: "The agent" };
  const count = dropped.items.length;
  const first = dropped.items[0];
  toast.warning(`Dropped ${plural(count, "queued message")} for ${name.title}`, {
    description: `${dropDescription(count, dropped.why, name.agent)}${
      first ? ` “${preview(first.text)}”${count > 1 ? ` and ${count - 1} more.` : ""}` : ""
    }`,
    action: {
      label: count === 1 ? "Copy it" : "Copy them",
      onClick: () => {
        void navigator.clipboard
          .writeText(dropped.items.map((item) => item.text).join("\n\n"))
          .catch(() => {});
      },
    },
  });
}

/** Copy what headers show into the store, when it changed. */
function publish() {
  const view: Record<string, FollowUpView> = {};
  for (const [paneId, queue] of queues) {
    if (queue.items.length > 0) view[paneId] = viewOf(queue);
  }
  const current = useKeel.getState().followUps;
  if (JSON.stringify(current) !== JSON.stringify(view)) useKeel.setState({ followUps: view });
}

function keepTimer() {
  if (queues.size > 0) timer ??= setInterval(tick, LOOK_EVERY_MS);
  else if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
}

function apply(paneId: string, result: Step) {
  if (result.dropped) announceDrop(paneId, result.dropped);
  if (hasWork(result.queue)) queues.set(paneId, result.queue);
  else {
    queues.delete(paneId);
    looks.delete(paneId);
  }
  if (result.send) void deliver(paneId, result.send.id);
}

/** Look at every pane with a queue, and act on what changed. */
function tick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const [paneId, queue] of [...queues]) {
      const look = lookAt(paneId);
      if (!look) {
        apply(paneId, dropAll(queue, "closed"));
        continue;
      }
      noteName(paneId);
      const result = step(queue, looks.get(paneId) ?? null, look, Date.now());
      looks.set(paneId, look);
      apply(paneId, result);
    }
    publish();
    keepTimer();
  } finally {
    ticking = false;
  }
}

/** Type one queued message, once the screen has settled and it still should. */
async function deliver(paneId: string, id: string, now = false) {
  if (delivering.has(paneId)) return;
  delivering.add(paneId);
  let sent = false;
  try {
    if (!now) await terminalQuiet(paneId, SETTLE);
    const queue = queues.get(paneId);
    const item = queue?.items.find((entry) => entry.id === id);
    const look = lookAt(paneId);
    if (!queue || !item || !look || look.owner !== item.owner) return;
    const ready =
      now ||
      (queue.hold === null &&
        queue.inFlight === null &&
        queue.items[0]?.id === id &&
        !isBusy(look.status) &&
        // You may have started typing while the screen settled.
        look.draft === null);
    if (!ready) return;
    if (!(await terminalType(paneId, item.text, true))) {
      // Held, so it is not tried again and again; Resume tries once more.
      const current = queues.get(paneId);
      if (current) queues.set(paneId, { ...current, hold: "unclear" });
      publish();
      toast.error(`Couldn't send the queued message to ${names.get(paneId)?.title ?? "the pane"}`, {
        description: "Its terminal didn't take it. The queue is held.",
      });
      return;
    }
    sent = true;
    const busy = isBusy(useKeel.getState().status[paneId] ?? "idle");
    queues.set(paneId, markSent(queues.get(paneId) ?? queue, id, Date.now(), busy));
    publish();
  } finally {
    delivering.delete(paneId);
    // Whatever changed while this waited was not acted on.
    if (!sent) setTimeout(tick, 0);
  }
}

// ---- What the UI can do, from any window -----------------------------------

/** The live agent in `paneId` gets `text` once its turn ends as done. */
export function queueFollowUp(paneId: string, text: string): boolean {
  const message = text.trim();
  if (!message) return false;
  if (inScreen()) {
    askMain("followUps:add", [paneId, message]);
    return true;
  }
  const owner = agentOwner(paneId);
  if (!owner) {
    toast.error("No agent is running in that pane", {
      description: "Messages can only be queued for an agent that is running.",
    });
    return false;
  }
  noteName(paneId);
  const item: FollowUp = { id: `follow-${++counter}`, text: message, owner };
  queues.set(paneId, enqueue(queues.get(paneId) ?? emptyQueue(), item));
  tick();
  return true;
}

function change(paneId: string, update: (queue: FollowUpQueue) => FollowUpQueue) {
  const queue = queues.get(paneId);
  if (!queue) return;
  queues.set(paneId, update(queue));
  tick();
}

export function editFollowUp(paneId: string, id: string, text: string) {
  if (inScreen()) return askMain("followUps:edit", [paneId, id, text]);
  change(paneId, (queue) => editItem(queue, id, text));
}

export function moveFollowUp(paneId: string, id: string, delta: -1 | 1) {
  if (inScreen()) return askMain("followUps:move", [paneId, id, delta]);
  change(paneId, (queue) => moveItem(queue, id, delta));
}

export function cancelFollowUp(paneId: string, id: string) {
  if (inScreen()) return askMain("followUps:cancel", [paneId, id]);
  change(paneId, (queue) => removeItem(queue, id));
}

/**
 * Let a held queue carry on with its next message. Held for what you were
 * typing, that is you saying the prompt can take it: the draft is let go.
 */
export function resumeFollowUps(paneId: string) {
  if (inScreen()) return askMain("followUps:resume", [paneId]);
  if (queues.get(paneId)?.hold === "typing") forgetDraft(paneId);
  change(paneId, resume);
}

/** Type this one now, whatever the pane is doing. */
export function sendFollowUpNow(paneId: string, id: string) {
  if (inScreen()) return askMain("followUps:now", [paneId, id]);
  void deliver(paneId, id, true);
}

runsInMain("followUps:add", (paneId: string, text: string) => queueFollowUp(paneId, text));
runsInMain("followUps:edit", editFollowUp);
runsInMain("followUps:move", moveFollowUp);
runsInMain("followUps:cancel", cancelFollowUp);
runsInMain("followUps:resume", resumeFollowUps);
runsInMain("followUps:now", sendFollowUpNow);

/** In the main window: follow every queued pane as the store changes. */
export function startFollowUps(): () => void {
  const stop = useKeel.subscribe((state, previous) => {
    if (queues.size === 0) return;
    if (
      state.status === previous.status &&
      state.projects === previous.projects &&
      state.exited === previous.exited &&
      state.generations === previous.generations
    ) {
      return;
    }
    tick();
  });
  return () => {
    stop();
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
}
