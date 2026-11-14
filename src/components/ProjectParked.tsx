/**
 * What the canvas shows for a parked project: what is asleep in it, since
 * when, and the one way back. Enter wakes it as well as the button does, so
 * selecting a parked project and then pressing Enter is the whole gesture.
 *
 * Selecting it never wakes it. Its editor panes run nothing, so they stay on
 * the canvas, laid out on their own (`asleepView`), and this shrinks to a bar
 * beneath them instead of covering them.
 */

import { useEffect, useRef } from "react";
import { Moon } from "lucide-react";

import { focusTerminal } from "@/components/Island";
import { Button } from "@/components/ui/button";
import { isEditableTarget } from "@/lib/keymap";
import { lookingAt, sinceLabel } from "@/lib/island";
import { AUTO_PARK_AFTER_MS, parkedCounts, parkedSummary } from "@/lib/parking";
import type { Project } from "@/lib/types";
import { useKeel } from "@/state/store";

const DAY_MS = 24 * 60 * 60 * 1000;

function wake(projectId: string) {
  useKeel.getState().wakeProject(projectId);
  const state = useKeel.getState();
  focusTerminal(lookingAt(state.projects, state.activeProjectId));
}

/** When it was parked, and by whom. */
function parkedWhen(project: Project, now: number): string {
  const parked = project.parked;
  if (!parked) return "";
  const since = sinceLabel(parked.at, now);
  return parked.auto
    ? `Keel left it asleep ${since}: it hadn't been opened in ${Math.round(AUTO_PARK_AFTER_MS / DAY_MS)} days.`
    : `Parked ${since}.`;
}

export function ProjectParked({
  project,
  compact,
}: {
  project: Project;
  /** Its editors are on the canvas: a bar under them, not a sheet over them. */
  compact: boolean;
}) {
  const card = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const counts = parkedCounts(project);

  // Arriving here puts the keyboard on Wake, so Enter wakes it. Not over
  // editors: the caret belongs to them.
  useEffect(() => {
    if (compact) return;
    button.current?.focus({ preventScroll: true });
  }, [project.id, compact]);

  // Enter from nowhere in particular — the canvas behind, a click on empty
  // ground — wakes it too. Rows, fields and dialogs keep their own Enter.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented || event.repeat) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      const fromNowhere =
        target === document.body ||
        (target instanceof Node && card.current?.contains(target) === true);
      if (!fromNowhere || isEditableTarget(target)) return;
      if (target === button.current) return; // The button's own click wakes it.
      event.preventDefault();
      wake(project.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [project.id]);

  const resume =
    counts.agents === 0
      ? ""
      : counts.fresh === 0
        ? counts.agents === 1
          ? " The agent picks up its conversation when you wake it."
          : " The agents pick up their conversations when you wake it."
        : counts.fresh === 1
          ? " 1 agent wakes into a new conversation: its old one was never captured."
          : ` ${counts.fresh} agents wake into new conversations: theirs were never captured.`;

  if (compact) {
    return (
      <div className="pointer-events-none absolute inset-x-3 bottom-3 z-30 flex justify-center">
        <div
          ref={card}
          className="pointer-events-auto flex h-10 min-w-0 max-w-full items-center gap-2.5 rounded-control border border-line-strong bg-popover pl-3 pr-1.5 text-body shadow-[var(--keel-lift)]"
        >
          <Moon aria-hidden className="size-3.5 shrink-0 text-faint" />
          <span className="min-w-0 truncate text-foreground">{project.name} is parked</span>
          <span className="min-w-0 truncate text-faint">{parkedSummary(counts)}</span>
          <Button ref={button} size="sm" className="shrink-0" onClick={() => wake(project.id)}>
            Wake
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="absolute inset-0 grid place-items-center">
      <div ref={card} className="w-[360px] text-center">
        <Moon aria-hidden className="mx-auto size-5 text-faint" />
        <p className="mt-3 text-title text-foreground">{project.name} is parked</p>
        <p className="mx-auto mt-2 max-w-[320px] text-body leading-relaxed text-dim">
          {parkedSummary(counts)}
          {resume}
        </p>
        <p className="mt-1.5 text-body text-faint">{parkedWhen(project, Date.now())}</p>
        <div className="mt-5 flex flex-col items-center gap-2">
          <Button ref={button} onClick={() => wake(project.id)}>
            Wake
          </Button>
          <span className="rounded-chip bg-veil-2 px-2 py-1 text-small font-medium text-faint">
            Enter
          </span>
        </div>
      </div>
    </div>
  );
}
