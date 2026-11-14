/**
 * The way into the Load view from the status bar, and the mark that says the
 * computer is under pressure.
 *
 * Most of the time it is a quiet gauge button. Only while the machine has
 * been under pressure for a while (`lib/pressure.ts`) does it grow words, in
 * the same voice as the Quiet chip beside it: what is high, "CPU busy" or
 * "Memory nearly full". Either way, clicking it opens the Load view.
 */

import { Gauge } from "lucide-react";

import { openLoad, useLoad } from "@/state/load";

const WHY: Record<string, string> = {
  "CPU busy": "the processor has been at least 90% busy for a while",
  "Memory nearly full": "committed memory is at 90% of what this computer can hold",
};

export function LoadChip() {
  const pressure = useLoad((state) => state.pressure);

  if (!pressure) {
    return (
      <button
        type="button"
        title="Load: what each terminal's processes are using"
        aria-label="Load"
        onClick={openLoad}
        className="k-icon-btn size-[22px]"
      >
        <Gauge className="size-3.5" />
      </button>
    );
  }

  const why = pressure
    .split(" · ")
    .map((part) => WHY[part])
    .filter(Boolean)
    .join(", and ");
  const title = `${why.charAt(0).toUpperCase()}${why.slice(1)}. Click to see what each terminal's processes are using.`;

  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={openLoad}
      className="flex h-[var(--keel-h-chip)] shrink-0 items-center gap-1.5 rounded-chip px-2 text-small font-medium text-dim transition-colors hover:bg-veil-2 hover:text-foreground"
    >
      <Gauge aria-hidden className="size-3" />
      {pressure}
    </button>
  );
}
