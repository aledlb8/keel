/**
 * Pieces the composers share: an agent's mark, and the keys every composer
 * answers to (Ctrl+Enter sends, Escape closes — the dialog does that one).
 */

import type { KeyboardEvent, ReactNode } from "react";

import { AgentMark } from "@/components/AgentMark";
import { agentAccent } from "@/lib/tokens";
import { useKeel } from "@/state/store";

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
