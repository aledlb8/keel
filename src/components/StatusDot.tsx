/**
 * What an agent is doing, in six pixels.
 *
 * Status is the only thing the chrome spends colour on, and every status mark
 * in the app — sidebar, rail, island, switcher, board, screen windows — draws
 * it from here: amber while an agent is working, blue while it is waiting for
 * your input, green once it has finished and you have not been back to it,
 * red when its turn stopped on an error. Everything else — idle agents and
 * plain shells alike — is a neutral grey.
 *
 * Amber and green sit at almost the same lightness, so colour alone cannot be
 * the whole signal. Waiting, the state that blocks an agent until you act, is
 * also the one drawn as a hollow ring rather than a filled dot.
 */

import type { CSSProperties, PointerEvent } from "react";

import { cn } from "@/lib/utils";
import type { PaneStatus } from "@/lib/types";

export const STATUS_COLOR: Record<PaneStatus, string> = {
  working: "var(--keel-working)",
  waiting: "var(--keel-waiting)",
  done: "var(--keel-done)",
  failed: "var(--keel-dead)",
  idle: "var(--keel-idle)",
};

export const STATUS_LABEL: Record<PaneStatus, string | undefined> = {
  working: "Working",
  waiting: "Waiting for input",
  done: "Done",
  failed: "Stopped on an error",
  idle: undefined,
};

/** The fill or ring for a status mark `size` pixels across. */
export function statusMark(status: PaneStatus, size: number): CSSProperties {
  const color = STATUS_COLOR[status];
  return status === "waiting"
    ? { background: "transparent", boxShadow: `inset 0 0 0 ${Math.max(1.5, size / 4)}px ${color}` }
    : { background: color };
}

export interface StatusDotProps {
  status: PaneStatus;
  /** Overrides the default 6px. */
  size?: number;
  className?: string;
  /**
   * A fuller tooltip ("Working 14m · quiet 12m"), worked out as the pointer
   * arrives rather than on a timer, so the duration in it is always current
   * and nothing re-renders while you are not looking.
   */
  describe?: () => string | null;
}

export function StatusDot({ status, size = 6, className, describe }: StatusDotProps) {
  return (
    <span
      aria-hidden
      title={STATUS_LABEL[status]}
      onPointerEnter={
        describe
          ? (event: PointerEvent<HTMLSpanElement>) => {
              const title = describe() ?? STATUS_LABEL[status];
              if (title) event.currentTarget.title = title;
              else event.currentTarget.removeAttribute("title");
            }
          : undefined
      }
      style={{ ...statusMark(status, size), width: size, height: size }}
      className={cn("shrink-0 rounded-full", className)}
    />
  );
}
