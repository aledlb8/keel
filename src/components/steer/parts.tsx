/**
 * Pieces the three composers share: an agent pane as a row you can pick, and
 * the keys every composer answers to (Ctrl+Enter sends, Escape closes — the
 * dialog does that one).
 */

import type { KeyboardEvent, ReactNode } from "react";
import { Check } from "lucide-react";

import { AgentMark } from "@/components/AgentMark";
import { StatusDot } from "@/components/StatusDot";
import { deliveryFor, deliveryLabel, type AgentTarget } from "@/lib/agentTargets";
import { agentAccent } from "@/lib/tokens";
import { relativeTo } from "@/lib/terminalLinks";
import type { RefBase } from "@/lib/agentMessage";
import { cn } from "@/lib/utils";
import { useKeel } from "@/state/store";

export const IS_WINDOWS =
  typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** Where an agent in `cwd` stands, for writing paths from there. */
export function refBase(root: string, cwd: string | null): RefBase {
  const rel = cwd ? relativeTo(cwd, root, IS_WINDOWS) : "";
  return { root, cwdRel: rel === null ? null : rel.replace(/\\/g, "/"), windows: IS_WINDOWS };
}

/** An agent's logo on its colour, looked up by id. */
export function TargetMark({ agentId, size = 16 }: { agentId: string; size?: number }) {
  const agent = useKeel((state) => state.agents.find((item) => item.id === agentId));
  return (
    <AgentMark
      agentId={agentId}
      name={agent?.name ?? agentId}
      accent={agentAccent(agent?.accent)}
      size={size}
    />
  );
}

/** Ctrl+Enter runs `submit`; Ctrl+Shift+Enter runs `alternate`, when there is one. */
export function submitKeys(submit: () => void, alternate?: () => void) {
  return (event: KeyboardEvent) => {
    if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.shiftKey) submit();
    else alternate?.();
  };
}

export function Keycap({ children }: { children: ReactNode }) {
  return <kbd className="k-keycap">{children}</kbd>;
}

/**
 * One agent pane in a list: its mark, its name, what it is doing. `role` says
 * whether picking it picks only it (a radio) or adds it (a checkbox).
 */
export function TargetRow({
  target,
  role,
  checked,
  detail,
  showDelivery,
  onToggle,
}: {
  target: AgentTarget;
  role: "radio" | "checkbox";
  checked: boolean;
  detail?: string | undefined;
  showDelivery?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={checked}
      data-selected={role === "radio" && checked ? "true" : undefined}
      data-target-row={target.paneId}
      onClick={onToggle}
      className="k-row k-row-dense mx-0 w-full gap-2"
    >
      {role === "checkbox" ? (
        <span className="k-check" aria-checked={checked}>
          {checked ? <Check aria-hidden strokeWidth={3} className="size-2.5" /> : null}
        </span>
      ) : null}
      <TargetMark agentId={target.agentId} />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span className={cn("max-w-full shrink-0 truncate", checked ? "text-foreground" : "text-dim")}>
          {target.title}
        </span>
        {detail ? <span className="min-w-0 truncate text-small text-faint">{detail}</span> : null}
      </span>
      {showDelivery ? (
        <span className="shrink-0 text-small text-faint">
          {deliveryLabel(deliveryFor(target.status))}
        </span>
      ) : null}
      <StatusDot status={target.status} className="mr-1" />
    </button>
  );
}

/** Up and Down move between the rows of a list of radios. */
export function moveInList(
  event: KeyboardEvent<HTMLElement>,
  ids: string[],
  current: string | null,
  pick: (id: string) => void,
) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (ids.length === 0) return;
  event.preventDefault();
  const at = current ? ids.indexOf(current) : -1;
  const next = event.key === "ArrowDown" ? Math.min(ids.length - 1, at + 1) : Math.max(0, at - 1);
  const id = ids[next];
  if (!id) return;
  pick(id);
  event.currentTarget
    .querySelector<HTMLElement>(`[data-target-row="${CSS.escape(id)}"]`)
    ?.focus();
}
