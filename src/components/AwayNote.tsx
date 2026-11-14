/**
 * "While you were away: 2 need you, 1 failed, 5 finished" — the island's
 * moment for coming back to Keel after agents did things without you (see
 * `startAgentLog`). It is one more island moment, not a panel: it never takes
 * the keyboard and covers nothing, it goes on the first key or click
 * anywhere, and clicking it opens the agent board's history.
 */

import { useEffect, type RefObject } from "react";

import { StatusDot } from "@/components/StatusDot";
import { summaryParts, type AwayPart, type AwaySummary } from "@/lib/agentLog";
import type { PaneStatus } from "@/lib/types";
import { dismissAwayNote, openAgentHistory } from "@/state/agentLog";

/**
 * The click or key that brought the window back lands just after the note
 * appears. It is how you came back, not an answer to the note.
 */
const ARM_MS = 600;

/** Holding a modifier is not pressing a key: Alt is still down from Alt+Tab. */
const MODIFIERS = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Meta", "Shift"]);

const PART_STATUS: Record<AwayPart, PaneStatus> = {
  waiting: "waiting",
  failed: "failed",
  finished: "done",
  exited: "idle",
};

/**
 * Let the note go on any key or click, wherever it lands. Keys still reach
 * whatever they were meant for; a click on the island itself is the note's own.
 */
export function useAwayDismiss(active: boolean, island: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!active) return;
    const armed = Date.now() + ARM_MS;
    const onKey = (event: KeyboardEvent) => {
      if (MODIFIERS.has(event.key) || Date.now() < armed) return;
      dismissAwayNote();
    };
    const onPointer = (event: PointerEvent) => {
      if (Date.now() < armed) return;
      if (event.target instanceof Node && island.current?.contains(event.target)) return;
      dismissAwayNote();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointer, true);
    };
  }, [active, island]);
}

export function AwayNote({ summary }: { summary: AwaySummary }) {
  return (
    <button
      type="button"
      onClick={openAgentHistory}
      title="See what happened in the agent board"
      className="k-focus-inset flex h-full items-center gap-2.5 rounded-full px-3"
    >
      <span className="text-body text-faint">While you were away</span>
      {summaryParts(summary).map((part) => (
        <span
          key={part.kind}
          className="flex items-center gap-1.5 text-body font-medium text-foreground"
        >
          <StatusDot status={PART_STATUS[part.kind]} />
          {part.text}
        </span>
      ))}
    </button>
  );
}
