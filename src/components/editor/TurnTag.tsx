/**
 * Which turn a turn's diff belongs to, where a commit's diff shows its hash:
 * the agent, and the stretch of time it covers — start of the turn to its end,
 * or to now while it runs. A turn from before a restart is no longer known by
 * name, only by its checkpoint.
 */

import { turnOfDiff, turnSpan } from "@/lib/turns";
import { useKeel } from "@/state/store";
import { useTurns } from "@/state/turns";

export function TurnTag({ base, rev }: { base: string; rev: string | undefined }) {
  const turn = useTurns((state) => turnOfDiff(state.turns, base, rev));
  const agent = useKeel((state) =>
    turn ? state.agents.find((item) => item.id === turn.agentId)?.name : undefined,
  );
  const to = rev ? "end of the turn" : "now";
  if (!turn) {
    return (
      <span className="k-tag" title={`From the start of a turn to the ${to}`}>
        Turn from <span className="font-mono">{base.slice(0, 7)}</span>
      </span>
    );
  }
  return (
    <span className="k-tag" title={`${turn.title}: from the start of the turn to the ${to}. Read-only.`}>
      {agent ? `${agent} turn` : "Turn"} · {turnSpan(turn)}
    </span>
  );
}
